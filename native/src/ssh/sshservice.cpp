#include "ssh/sshservice.h"

#include "core/log.h"
#include "core/paths.h"
#include "ssh/shellsession.h"
#include "ssh/tunnel.h"

#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QThread>

#include <libssh2.h>
#include <libssh2_sftp.h>

#include <algorithm>
#include <chrono>
#include <cstring>

namespace ssh {

namespace {

constexpr int kMaxOutputBytes = 2000000;
constexpr int kChunk = 65536;

unsigned long attributePerms(const LIBSSH2_SFTP_ATTRIBUTES &attributes)
{
    return (attributes.flags & LIBSSH2_SFTP_ATTR_PERMISSIONS) ? attributes.permissions : 0;
}

bool isDirectory(unsigned long permissions)
{
    return (permissions & LIBSSH2_SFTP_S_IFMT) == LIBSSH2_SFTP_S_IFDIR;
}

bool isSymlink(unsigned long permissions)
{
    return (permissions & LIBSSH2_SFTP_S_IFMT) == LIBSSH2_SFTP_S_IFLNK;
}

class SftpSession {
public:
    explicit SftpSession(LIBSSH2_SESSION *session)
        : sftp_(libssh2_sftp_init(session))
    {
        if (!sftp_)
            throw SshError(QStringLiteral("SFTP 不可用"));
    }

    ~SftpSession()
    {
        if (sftp_)
            libssh2_sftp_shutdown(sftp_);
    }

    SftpSession(const SftpSession &) = delete;
    SftpSession &operator=(const SftpSession &) = delete;

    LIBSSH2_SFTP *get() const { return sftp_; }

private:
    LIBSSH2_SFTP *sftp_ = nullptr;
};

void lockConnection(const std::shared_ptr<SshConnection> &connection)
{
    if (!connection->mutex().try_lock_for(std::chrono::seconds(30)))
        throw SshError(QStringLiteral("连接正忙，请稍后重试"));
}

class ConnectionGuard {
public:
    explicit ConnectionGuard(std::shared_ptr<SshConnection> connection, QString *error)
        : connection_(std::move(connection)), error_(error)
    {
        std::timed_mutex &mutex = connection_->mutex();
        if (!mutex.try_lock_for(std::chrono::seconds(30))) {
            if (error_)
                *error_ = QStringLiteral("连接正忙，请稍后重试");
            locked_ = false;
            return;
        }
        locked_ = true;
    }

    ~ConnectionGuard()
    {
        if (locked_)
            connection_->mutex().unlock();
    }

    bool locked() const { return locked_; }

private:
    std::shared_ptr<SshConnection> connection_;
    QString *error_ = nullptr;
    bool locked_ = false;
};

QJsonObject entryJson(const QString &base, const char *name, const LIBSSH2_SFTP_ATTRIBUTES &attributes)
{
    const unsigned long permissions = attributePerms(attributes);
    const QString entryName = QString::fromUtf8(name);
    const QString full = base == QLatin1String(".") ? entryName
                                                     : (base.endsWith(QLatin1Char('/')) ? base + entryName
                                                                                        : base + QLatin1Char('/') + entryName);
    QJsonObject entry;
    entry.insert(QStringLiteral("name"), entryName);
    entry.insert(QStringLiteral("path"), full);
    entry.insert(QStringLiteral("is_dir"), isDirectory(permissions));
    entry.insert(QStringLiteral("is_link"), isSymlink(permissions));
    entry.insert(QStringLiteral("size"),
                 static_cast<double>((attributes.flags & LIBSSH2_SFTP_ATTR_SIZE) ? attributes.filesize : 0));
    entry.insert(QStringLiteral("mtime"),
                 core::isoFromMs(static_cast<qint64>((attributes.flags & LIBSSH2_SFTP_ATTR_ACMODTIME)
                                                         ? attributes.mtime
                                                         : 0)
                                 * 1000));
    entry.insert(QStringLiteral("mode"), sftpModeString(permissions));
    return entry;
}

int removeEntry(LIBSSH2_SFTP *sftp, const QString &path, bool recursive)
{
    LIBSSH2_SFTP_ATTRIBUTES attributes{};
    const QByteArray native = path.toUtf8();
    if (libssh2_sftp_lstat(sftp, native.constData(), &attributes) != 0)
        throw SshError(QStringLiteral("路径不存在（%1）").arg(path));

    const unsigned long permissions = attributePerms(attributes);
    if (isSymlink(permissions) || !isDirectory(permissions)) {
        if (libssh2_sftp_unlink(sftp, native.constData()) != 0)
            throw SshError(QStringLiteral("删除失败（%1）").arg(path));
        return 1;
    }
    if (!recursive) {
        if (libssh2_sftp_rmdir(sftp, native.constData()) != 0)
            throw SshError(QStringLiteral("删除目录失败（%1）").arg(path));
        return 1;
    }

    LIBSSH2_SFTP_HANDLE *handle = libssh2_sftp_opendir(sftp, native.constData());
    if (!handle)
        throw SshError(QStringLiteral("列目录失败（%1）").arg(path));

    QStringList children;
    char name[512];
    char longEntry[512];
    LIBSSH2_SFTP_ATTRIBUTES childAttributes{};
    int rc = 0;
    while ((rc = libssh2_sftp_readdir_ex(handle, name, sizeof(name), longEntry, sizeof(longEntry),
                                         &childAttributes))
           > 0) {
        const QString childName = QString::fromUtf8(name);
        if (childName == QLatin1String(".") || childName == QLatin1String(".."))
            continue;
        children.append(childName);
    }
    libssh2_sftp_closedir(handle);
    if (rc < 0)
        throw SshError(QStringLiteral("列目录失败（%1）").arg(path));

    int removed = 0;
    for (const QString &child : children) {
        const QString childPath = path.endsWith(QLatin1Char('/')) ? path + child : path + QLatin1Char('/') + child;
        removed += removeEntry(sftp, childPath, true);
    }
    if (libssh2_sftp_rmdir(sftp, native.constData()) != 0)
        throw SshError(QStringLiteral("删除目录失败（%1）").arg(path));
    return removed + 1;
}

} // namespace

QString sftpModeString(unsigned long permissions)
{
    return QStringLiteral("0o") + QString::number(permissions & 07777, 8);
}

QJsonObject ExecResult::toJson() const
{
    QJsonObject object;
    object.insert(QStringLiteral("host"), QStringLiteral("%1 (%2)").arg(hostName, hostId));
    object.insert(QStringLiteral("command"), command);
    object.insert(QStringLiteral("exit_code"), exitCode);
    object.insert(QStringLiteral("timed_out"), timedOut);
    object.insert(QStringLiteral("truncated"), truncated);
    object.insert(QStringLiteral("duration_ms"), durationMs);
    object.insert(QStringLiteral("stdout"), out);
    object.insert(QStringLiteral("stderr"), err);
    return object;
}

QJsonObject SessionInfo::toJson() const
{
    QJsonObject object;
    object.insert(QStringLiteral("session_id"), id);
    object.insert(QStringLiteral("host_id"), hostId);
    object.insert(QStringLiteral("host_name"), hostName);
    object.insert(QStringLiteral("server_version"), serverVersion);
    object.insert(QStringLiteral("fingerprint"), fingerprint);
    object.insert(QStringLiteral("created_at"), core::isoFromMs(createdAt));
    object.insert(QStringLiteral("idle_seconds"),
                  static_cast<double>((core::nowMs() - lastUsed) / 1000));
    return object;
}

SshService::SshService(std::shared_ptr<core::HostStore> store)
    : store_(std::move(store)), settings_(core::Settings::load().normalized())
{
}

void SshService::applySettings(const core::Settings &settings)
{
    std::lock_guard<std::mutex> guard(mutex_);
    settings_ = settings.normalized();
}

core::Settings SshService::settings() const
{
    std::lock_guard<std::mutex> guard(mutex_);
    return settings_;
}

int SshService::effectiveTimeout(const core::Host &host, double explicitTimeout) const
{
    if (explicitTimeout > 0)
        return static_cast<int>(explicitTimeout);
    if (host.timeout > 0)
        return static_cast<int>(host.timeout);
    std::lock_guard<std::mutex> guard(mutex_);
    return settings_.connectTimeout;
}

std::shared_ptr<SshConnection> SshService::openClient(const core::Host &host, double timeoutSeconds)
{
    return SshConnection::open(host, effectiveTimeout(host, timeoutSeconds));
}

QJsonObject SshService::testConnectionHost(const core::Host &host, double timeoutSeconds)
{
    const auto connection = openClient(host, timeoutSeconds);
    QJsonObject result;
    result.insert(QStringLiteral("ok"), true);
    result.insert(QStringLiteral("host"), host.endpoint());
    result.insert(QStringLiteral("server_version"), connection->serverVersion());
    result.insert(QStringLiteral("fingerprint"), connection->fingerprint());
    result.insert(QStringLiteral("connect_timeout"), effectiveTimeout(host, timeoutSeconds));
    connection->close();
    return result;
}

QJsonObject SshService::testConnection(const QString &hostId, double timeoutSeconds)
{
    return testConnectionHost(store_->get(hostId), timeoutSeconds);
}

QJsonObject SshService::connect(const QString &hostId)
{
    const core::Host host = store_->get(hostId);
    {
        std::lock_guard<std::mutex> guard(mutex_);
        for (auto &entry : sessions_) {
            LiveSession &session = entry.second;
            if (session.info.hostId == hostId && session.connection && session.connection->alive()) {
                session.info.lastUsed = core::nowMs();
                return session.info.toJson();
            }
        }
    }

    auto connection = openClient(host, 0);

    SessionInfo info;
    info.id = core::newId();
    info.hostId = host.id;
    info.hostName = host.display();
    info.serverVersion = connection->serverVersion();
    info.fingerprint = connection->fingerprint();
    info.createdAt = core::nowMs();
    info.lastUsed = info.createdAt;

    std::unique_lock<std::mutex> guard(mutex_);
    for (auto &entry : sessions_) {
        LiveSession &session = entry.second;
        if (session.info.hostId == hostId && session.connection && session.connection->alive()) {
            session.info.lastUsed = core::nowMs();
            QJsonObject reused = session.info.toJson();
            guard.unlock();
            connection->close();
            return reused;
        }
    }
    LiveSession live;
    live.info = info;
    live.connection = connection;
    sessions_[info.id] = live;
    return info.toJson();
}

bool SshService::disconnect(const QString &sessionId)
{
    std::shared_ptr<SshConnection> connection;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        auto it = sessions_.find(sessionId);
        if (it == sessions_.end())
            return false;
        connection = it->second.connection;
        sessions_.erase(it);
    }
    if (connection)
        connection->close();
    return true;
}

void SshService::closeAll()
{
    std::map<QString, LiveSession> sessions;
    std::map<QString, std::shared_ptr<LocalTunnel>> tunnels;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        sessions.swap(sessions_);
        tunnels.swap(tunnels_);
    }
    for (auto &entry : sessions) {
        if (entry.second.connection)
            entry.second.connection->close();
    }
    for (auto &entry : tunnels)
        entry.second->stop();
}

QJsonArray SshService::listSessions()
{
    QJsonArray result;
    QVector<QString> stale;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        for (auto &entry : sessions_) {
            LiveSession &session = entry.second;
            if (session.connection && session.connection->alive())
                result.append(session.info.toJson());
            else
                stale.append(entry.first);
        }
    }
    for (const QString &id : stale)
        disconnect(id);
    return result;
}

QJsonArray SshService::listTunnels()
{
    QVector<std::shared_ptr<LocalTunnel>> snapshot;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        for (auto &entry : tunnels_)
            snapshot.append(entry.second);
    }

    QJsonArray result;
    QVector<QString> dead;
    for (const auto &tunnel : snapshot) {
        result.append(tunnel->toJson());
        if (!tunnel->active())
            dead.append(tunnel->id);
    }
    for (const QString &id : dead)
        tunnelStop(id);
    return result;
}

void SshService::cleanupIdle(double maxIdleSeconds)
{
    const qint64 now = core::nowMs();
    QVector<QString> idle;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        for (auto &entry : sessions_) {
            if ((now - entry.second.info.lastUsed) / 1000.0 > maxIdleSeconds)
                idle.append(entry.first);
        }
    }
    for (const QString &id : idle) {
        core::logInfo(QStringLiteral("回收空闲会话 %1").arg(id));
        disconnect(id);
    }
}

void SshService::purgeHost(const QString &hostId)
{
    QVector<QString> sessionIds;
    QVector<QString> tunnelIds;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        for (auto &entry : sessions_) {
            if (entry.second.info.hostId == hostId)
                sessionIds.append(entry.first);
        }
        for (auto &entry : tunnels_) {
            if (entry.second->hostId == hostId)
                tunnelIds.append(entry.first);
        }
    }
    for (const QString &id : sessionIds)
        disconnect(id);
    for (const QString &id : tunnelIds)
        tunnelStop(id);
}

SshService::LiveSession *SshService::findSession(const QString &sessionId)
{
    auto it = sessions_.find(sessionId);
    if (it == sessions_.end())
        return nullptr;
    return &it->second;
}

std::shared_ptr<SshConnection> SshService::ensureSession(const QString &hostId)
{
    {
        std::lock_guard<std::mutex> guard(mutex_);
        for (auto &entry : sessions_) {
            LiveSession &session = entry.second;
            if (session.info.hostId == hostId && session.connection && session.connection->alive()) {
                session.info.lastUsed = core::nowMs();
                return session.connection;
            }
        }
    }
    const QJsonObject info = connect(hostId);
    const QString sessionId = info.value(QStringLiteral("session_id")).toString();
    std::lock_guard<std::mutex> guard(mutex_);
    LiveSession *session = findSession(sessionId);
    if (!session)
        throw SshError(QStringLiteral("会话创建失败: %1").arg(sessionId));
    session->info.lastUsed = core::nowMs();
    return session->connection;
}

std::pair<core::Host, std::shared_ptr<SshConnection>> SshService::resolve(const QString &hostId,
                                                                         const QString &sessionId)
{
    if (!sessionId.isEmpty()) {
        std::shared_ptr<SshConnection> connection;
        QString sessionHostId;
        bool alive = false;
        {
            std::lock_guard<std::mutex> guard(mutex_);
            LiveSession *session = findSession(sessionId);
            if (!session)
                throw SshError(QStringLiteral("会话不存在: %1").arg(sessionId));
            sessionHostId = session->info.hostId;
            connection = session->connection;
            alive = connection && connection->alive();
            if (alive)
                session->info.lastUsed = core::nowMs();
        }
        if (!alive) {
            disconnect(sessionId);
            throw SshError(QStringLiteral("会话已断开: %1").arg(sessionId));
        }
        return {store_->get(sessionHostId), connection};
    }
    if (hostId.isEmpty())
        throw SshError(QStringLiteral("需要提供 host_id 或 session_id"));
    return {store_->get(hostId), ensureSession(hostId)};
}

ExecResult SshService::execute(const QString &command, const QString &hostId, const QString &sessionId,
                               double timeoutSeconds)
{
    const QString trimmed = command.trimmed();
    if (trimmed.isEmpty())
        throw SshError(QStringLiteral("命令不能为空"));

    const double timeout = std::max(1.0, timeoutSeconds);
    auto resolved = resolve(hostId, sessionId);
    const core::Host &host = resolved.first;
    const auto &connection = resolved.second;

    QString lockError;
    ConnectionGuard guard(connection, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    LIBSSH2_SESSION *session = connection->session();
    QElapsedTimer timer;
    timer.start();

    LIBSSH2_CHANNEL *channel = libssh2_channel_open_session(session);
    if (!channel)
        throw SshError(QStringLiteral("命令通道打开失败: %1").arg(connection->lastError()));

    const QByteArray payload = trimmed.toUtf8();
    if (libssh2_channel_exec(channel, payload.constData()) != 0) {
        libssh2_channel_free(channel);
        throw SshError(QStringLiteral("命令执行失败: %1").arg(connection->lastError()));
    }

    QByteArray out;
    QByteArray err;
    bool timedOut = false;
    bool truncated = false;
    const qint64 timeoutMs = static_cast<qint64>(timeout * 1000.0);
    connection->setTimeout(150);

    std::vector<char> buffer(kChunk);
    while (true) {
        ssize_t read = 0;
        while ((read = libssh2_channel_read(channel, buffer.data(), buffer.size())) > 0) {
            out.append(buffer.data(), static_cast<int>(read));
            if (out.size() + err.size() > kMaxOutputBytes) {
                truncated = true;
                break;
            }
        }
        while (!truncated
               && (read = libssh2_channel_read_stderr(channel, buffer.data(), buffer.size())) > 0) {
            err.append(buffer.data(), static_cast<int>(read));
            if (out.size() + err.size() > kMaxOutputBytes) {
                truncated = true;
                break;
            }
        }
        if (truncated)
            break;
        if (libssh2_channel_eof(channel) == 1)
            break;
        if (timer.elapsed() > timeoutMs) {
            timedOut = true;
            break;
        }
        QThread::msleep(10);
    }

    int exitCode = -1;
    if (!timedOut && !truncated)
        exitCode = libssh2_channel_get_exit_status(channel);

    libssh2_channel_close(channel);
    libssh2_channel_free(channel);
    connection->setTimeout(effectiveTimeout(host, 0) * 1000);

    if (truncated) {
        const int allowed = std::max(0, kMaxOutputBytes - err.size());
        out.truncate(allowed);
    }

    ExecResult result;
    result.hostId = host.id;
    result.hostName = host.display();
    result.command = trimmed;
    result.exitCode = exitCode;
    result.out = QString::fromUtf8(out);
    if (truncated)
        result.out += QStringLiteral("\n...[输出超过上限已截断]");
    result.err = QString::fromUtf8(err);
    result.durationMs = static_cast<int>(timer.elapsed());
    result.timedOut = timedOut;
    result.truncated = truncated;
    return result;
}

QJsonObject SshService::sftpList(const QString &hostId, const QString &path)
{
    const QString target = path.isEmpty() ? QStringLiteral(".") : path;
    auto resolved = resolve(hostId, QString());
    QString lockError;
    ConnectionGuard guard(resolved.second, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    SftpSession sftp(resolved.second->session());
    const QByteArray native = target.toUtf8();
    LIBSSH2_SFTP_HANDLE *handle = libssh2_sftp_opendir(sftp.get(), native.constData());
    if (!handle)
        throw SshError(QStringLiteral("列目录失败（%1）").arg(target));

    QJsonArray entries;
    char name[512];
    char longEntry[512];
    LIBSSH2_SFTP_ATTRIBUTES attributes{};
    int rc = 0;
    while ((rc = libssh2_sftp_readdir_ex(handle, name, sizeof(name), longEntry, sizeof(longEntry),
                                         &attributes))
           > 0) {
        const QString entryName = QString::fromUtf8(name);
        if (entryName == QLatin1String(".") || entryName == QLatin1String(".."))
            continue;
        entries.append(entryJson(target, name, attributes));
    }
    libssh2_sftp_closedir(handle);
    if (rc < 0)
        throw SshError(QStringLiteral("列目录失败（%1）").arg(target));

    QVector<QJsonObject> sorted;
    for (const QJsonValue &value : entries)
        sorted.append(value.toObject());
    std::sort(sorted.begin(), sorted.end(), [](const QJsonObject &a, const QJsonObject &b) {
        const bool aDir = a.value(QStringLiteral("is_dir")).toBool();
        const bool bDir = b.value(QStringLiteral("is_dir")).toBool();
        if (aDir != bDir)
            return aDir;
        return a.value(QStringLiteral("name")).toString().toLower()
            < b.value(QStringLiteral("name")).toString().toLower();
    });

    QJsonArray result;
    for (const QJsonObject &object : sorted)
        result.append(object);

    QJsonObject payload;
    payload.insert(QStringLiteral("path"), target);
    payload.insert(QStringLiteral("entries"), result);
    payload.insert(QStringLiteral("count"), result.size());
    return payload;
}

QJsonObject SshService::sftpRead(const QString &hostId, const QString &path, int maxBytes)
{
    const int limit = std::max(1, std::min(maxBytes > 0 ? maxBytes : 65536, kMaxOutputBytes));
    auto resolved = resolve(hostId, QString());
    QString lockError;
    ConnectionGuard guard(resolved.second, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    SftpSession sftp(resolved.second->session());
    const QByteArray native = path.toUtf8();
    LIBSSH2_SFTP_HANDLE *handle = libssh2_sftp_open(sftp.get(), native.constData(), LIBSSH2_FXF_READ, 0);
    if (!handle)
        throw SshError(QStringLiteral("读取失败（%1）").arg(path));

    QByteArray data;
    std::vector<char> buffer(kChunk);
    while (data.size() <= limit) {
        const ssize_t read = libssh2_sftp_read(handle, buffer.data(), buffer.size());
        if (read == 0)
            break;
        if (read < 0) {
            libssh2_sftp_close(handle);
            throw SshError(QStringLiteral("读取失败（%1）").arg(path));
        }
        data.append(buffer.data(), static_cast<int>(read));
    }
    libssh2_sftp_close(handle);

    const bool truncated = data.size() > limit;
    if (truncated)
        data.truncate(limit);

    QJsonObject result;
    result.insert(QStringLiteral("path"), path);
    result.insert(QStringLiteral("content"), QString::fromUtf8(data));
    result.insert(QStringLiteral("truncated"), truncated);
    result.insert(QStringLiteral("bytes"), data.size());
    return result;
}

QJsonObject SshService::sftpWrite(const QString &hostId, const QString &path, const QString &content,
                                  bool append)
{
    const QByteArray payload = content.toUtf8();
    auto resolved = resolve(hostId, QString());
    QString lockError;
    ConnectionGuard guard(resolved.second, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    SftpSession sftp(resolved.second->session());
    const QByteArray native = path.toUtf8();
    const unsigned long flags = LIBSSH2_FXF_WRITE | LIBSSH2_FXF_CREAT
        | (append ? LIBSSH2_FXF_APPEND : (LIBSSH2_FXF_TRUNC));
    LIBSSH2_SFTP_HANDLE *handle = libssh2_sftp_open(sftp.get(), native.constData(), flags,
                                                    0644);
    if (!handle)
        throw SshError(QStringLiteral("写入失败（%1）").arg(path));

    int offset = 0;
    while (offset < payload.size()) {
        const ssize_t written = libssh2_sftp_write(handle, payload.constData() + offset,
                                                   static_cast<size_t>(payload.size() - offset));
        if (written < 0) {
            libssh2_sftp_close(handle);
            throw SshError(QStringLiteral("写入失败（%1）").arg(path));
        }
        offset += static_cast<int>(written);
    }
    libssh2_sftp_close(handle);

    QJsonObject result;
    result.insert(QStringLiteral("path"), path);
    result.insert(QStringLiteral("bytes"), payload.size());
    result.insert(QStringLiteral("append"), append);
    return result;
}

void SshService::sftpMkdir(const QString &hostId, const QString &path)
{
    auto resolved = resolve(hostId, QString());
    QString lockError;
    ConnectionGuard guard(resolved.second, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    SftpSession sftp(resolved.second->session());
    const QByteArray native = path.toUtf8();
    if (libssh2_sftp_mkdir(sftp.get(), native.constData(),
                           0755)
        != 0)
        throw SshError(QStringLiteral("创建目录失败（%1）").arg(path));
}

int SshService::sftpRemove(const QString &hostId, const QString &path, bool recursive)
{
    const QString clean = path.trimmed();
    if (recursive
        && (clean.isEmpty() || clean == QLatin1String("/") || clean == QLatin1String(".")
            || clean == QLatin1String("~") || clean == QLatin1String("./")))
        throw SshError(QStringLiteral("拒绝对根路径执行递归删除: %1")
                           .arg(clean.isEmpty() ? QStringLiteral("(空)") : clean));

    auto resolved = resolve(hostId, QString());
    QString lockError;
    ConnectionGuard guard(resolved.second, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    SftpSession sftp(resolved.second->session());
    return removeEntry(sftp.get(), clean.isEmpty() ? QStringLiteral(".") : clean, recursive);
}

QJsonObject SshService::sftpUpload(const QString &hostId, const QString &localPath,
                                   const QString &remotePath)
{
    const QString source = core::expandUser(localPath);
    QFile local(source);
    if (!local.exists() || !local.open(QIODevice::ReadOnly))
        throw SshError(QStringLiteral("本地文件不存在: %1").arg(source));

    auto resolved = resolve(hostId, QString());
    QString lockError;
    ConnectionGuard guard(resolved.second, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    SftpSession sftp(resolved.second->session());
    const QByteArray native = remotePath.toUtf8();
    LIBSSH2_SFTP_HANDLE *handle = libssh2_sftp_open(sftp.get(), native.constData(),
                                                    LIBSSH2_FXF_WRITE | LIBSSH2_FXF_CREAT
                                                        | LIBSSH2_FXF_TRUNC,
                                                    0644);
    if (!handle) {
        local.close();
        throw SshError(QStringLiteral("上传失败: 无法打开远端文件 %1").arg(remotePath));
    }

    qint64 total = 0;
    QByteArray chunk;
    while (!(chunk = local.read(kChunk)).isEmpty()) {
        int offset = 0;
        while (offset < chunk.size()) {
            const ssize_t written = libssh2_sftp_write(handle, chunk.constData() + offset,
                                                       static_cast<size_t>(chunk.size() - offset));
            if (written < 0) {
                libssh2_sftp_close(handle);
                local.close();
                throw SshError(QStringLiteral("上传失败: 远端写入错误"));
            }
            offset += static_cast<int>(written);
        }
        total += chunk.size();
    }
    libssh2_sftp_close(handle);
    local.close();

    QJsonObject result;
    result.insert(QStringLiteral("local_path"), source);
    result.insert(QStringLiteral("remote_path"), remotePath);
    result.insert(QStringLiteral("bytes"), static_cast<double>(total));
    return result;
}

QJsonObject SshService::sftpDownload(const QString &hostId, const QString &remotePath,
                                     const QString &localPath)
{
    const QString target = core::expandUser(localPath);
    QDir().mkpath(QFileInfo(target).absolutePath());

    auto resolved = resolve(hostId, QString());
    QString lockError;
    ConnectionGuard guard(resolved.second, &lockError);
    if (!guard.locked())
        throw SshError(lockError);

    SftpSession sftp(resolved.second->session());
    const QByteArray native = remotePath.toUtf8();
    LIBSSH2_SFTP_HANDLE *handle = libssh2_sftp_open(sftp.get(), native.constData(), LIBSSH2_FXF_READ, 0);
    if (!handle)
        throw SshError(QStringLiteral("下载失败: 无法打开远端文件 %1").arg(remotePath));

    QFile local(target);
    if (!local.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        libssh2_sftp_close(handle);
        throw SshError(QStringLiteral("下载失败: 无法写入本地文件 %1").arg(target));
    }

    qint64 total = 0;
    std::vector<char> buffer(kChunk);
    while (true) {
        const ssize_t read = libssh2_sftp_read(handle, buffer.data(), buffer.size());
        if (read == 0)
            break;
        if (read < 0) {
            libssh2_sftp_close(handle);
            local.close();
            throw SshError(QStringLiteral("下载失败: 远端读取错误"));
        }
        local.write(buffer.data(), read);
        total += read;
    }
    libssh2_sftp_close(handle);
    local.close();

    QJsonObject result;
    result.insert(QStringLiteral("local_path"), target);
    result.insert(QStringLiteral("remote_path"), remotePath);
    result.insert(QStringLiteral("bytes"), static_cast<double>(total));
    return result;
}

QJsonObject SshService::tunnelStart(const QString &hostId, int localPort, const QString &remoteHost,
                                    int remotePort)
{
    if (localPort < 0 || localPort > 65535)
        throw SshError(QStringLiteral("本地端口必须在 0-65535 之间（0 表示自动分配）"));
    if (remotePort < 1 || remotePort > 65535)
        throw SshError(QStringLiteral("目标端口必须在 1-65535 之间"));
    const QString remote = remoteHost.trimmed();
    if (remote.isEmpty())
        throw SshError(QStringLiteral("目标主机不能为空"));

    const core::Host host = store_->get(hostId);
    auto tunnel = LocalTunnel::start(host, localPort, remote, remotePort, effectiveTimeout(host, 0));
    {
        std::lock_guard<std::mutex> guard(mutex_);
        tunnels_[tunnel->id] = tunnel;
    }
    core::logInfo(QStringLiteral("端口转发启动 %1 -> %2:%3")
                      .arg(tunnel->localPort)
                      .arg(remote)
                      .arg(remotePort));
    return tunnel->toJson();
}

bool SshService::tunnelStop(const QString &tunnelId)
{
    std::shared_ptr<LocalTunnel> tunnel;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        auto it = tunnels_.find(tunnelId);
        if (it == tunnels_.end())
            return false;
        tunnel = it->second;
        tunnels_.erase(it);
    }
    tunnel->stop();
    return true;
}

std::shared_ptr<ShellSession> SshService::openShell(const QString &hostId, int cols, int rows,
                                                   std::function<void(const QByteArray &)> onData,
                                                   std::function<void()> onClosed)
{
    const core::Host host = store_->get(hostId);
    auto connection = openClient(host, 0);
    auto shell = std::make_shared<ShellSession>(connection, cols, rows);
    shell->onData = std::move(onData);
    shell->onClosed = std::move(onClosed);
    shell->start();
    return shell;
}

} // namespace ssh
