#include "core/store.h"

#include "core/log.h"
#include "core/paths.h"

#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QMutex>
#include <QMutexLocker>
#include <QThread>

#include <windows.h>

namespace core {

namespace {

QMutex g_storeMutex;
constexpr int kRecordVersion = 1;

QString lastErrorText(DWORD code)
{
    return QStringLiteral("错误 %1").arg(code);
}

} // namespace

FileLock::FileLock(const QString &path, double timeoutSeconds)
{
    const QString lockPath = path + QStringLiteral(".lock");
    QDir().mkpath(QFileInfo(lockPath).absolutePath());
    const std::wstring native = QDir::toNativeSeparators(lockPath).toStdWString();
    HANDLE handle = CreateFileW(native.c_str(), GENERIC_READ | GENERIC_WRITE,
                                FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                                FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE)
        throw StoreError(QStringLiteral("无法打开锁文件: %1（%2）").arg(lockPath, lastErrorText(GetLastError())));

    const qint64 deadline = nowMs() + static_cast<qint64>(timeoutSeconds * 1000.0);
    OVERLAPPED overlapped{};
    while (true) {
        if (LockFileEx(handle, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &overlapped)) {
            handle_ = handle;
            return;
        }
        const DWORD error = GetLastError();
        if (error != ERROR_LOCK_VIOLATION && error != ERROR_IO_PENDING) {
            CloseHandle(handle);
            throw StoreError(QStringLiteral("文件锁失败: %1（%2）").arg(lockPath, lastErrorText(error)));
        }
        if (nowMs() > deadline) {
            CloseHandle(handle);
            throw StoreError(QStringLiteral("文件被占用: %1").arg(path));
        }
        QThread::msleep(50);
        overlapped.Offset = 0;
        overlapped.OffsetHigh = 0;
    }
}

FileLock::~FileLock()
{
    if (handle_ == nullptr)
        return;
    HANDLE handle = static_cast<HANDLE>(handle_);
    OVERLAPPED overlapped{};
    UnlockFileEx(handle, 0, 1, 0, &overlapped);
    CloseHandle(handle);
    handle_ = nullptr;
}

HostStore::HostStore(QString path)
    : path_(path.isEmpty() ? hostsFile() : std::move(path))
{
}

QJsonArray HostStore::readRecords() const
{
    QFile file(path_);
    if (!file.exists())
        return QJsonArray();
    if (!file.open(QIODevice::ReadOnly))
        throw StoreError(QStringLiteral("主机清单无法读取: %1").arg(file.errorString()));
    const QByteArray data = file.readAll();
    file.close();

    QJsonParseError error{};
    const QJsonDocument document = QJsonDocument::fromJson(data, &error);
    if (error.error != QJsonParseError::NoError) {
        const QString backup = quarantineCorrupt();
        throw StoreError(QStringLiteral("主机清单已损坏，原文件已备份到 %1，请修复或删除后重试").arg(backup));
    }
    if (!document.isObject() || !document.object().value(QStringLiteral("hosts")).isArray()) {
        const QString backup = quarantineCorrupt();
        throw StoreError(QStringLiteral("主机清单结构无效，原文件已备份到 %1，请修复或删除后重试").arg(backup));
    }
    return document.object().value(QStringLiteral("hosts")).toArray();
}

QString HostStore::quarantineCorrupt() const
{
    const QFileInfo info(path_);
    const QString backup = info.absolutePath() + QLatin1Char('/') + info.fileName() + QStringLiteral(".corrupt-")
        + QDateTime::currentDateTime().toString(QStringLiteral("yyyyMMdd-HHmmss"));
    if (QFile::rename(path_, backup)) {
        logError(QStringLiteral("主机清单损坏，已隔离到 %1").arg(backup));
    } else {
        logError(QStringLiteral("主机清单损坏且无法隔离: %1").arg(path_));
    }
    return backup;
}

void HostStore::writeRecords(const QJsonArray &records) const
{
    QJsonObject payload;
    payload.insert(QStringLiteral("version"), kRecordVersion);
    payload.insert(QStringLiteral("hosts"), records);
    atomicWrite(path_, QJsonDocument(payload).toJson(QJsonDocument::Indented));
}

QVector<Host> HostStore::listHosts() const
{
    QMutexLocker locker(&g_storeMutex);
    QVector<Host> hosts;
    const QJsonArray records = readRecords();
    for (const QJsonValue &value : records) {
        if (!value.isObject())
            continue;
        const QJsonObject record = value.toObject();
        try {
            Host host = Host::fromRecord(record);
            if (host.port < 1 || host.port > 65535)
                continue;
            hosts.append(host);
        } catch (const std::exception &error) {
            logWarning(QStringLiteral("跳过无效主机记录: %1").arg(QString::fromUtf8(error.what())));
        }
    }
    std::sort(hosts.begin(), hosts.end(), [](const Host &a, const Host &b) {
        const int groupCompare = QString::compare(a.group, b.group, Qt::CaseInsensitive);
        if (groupCompare != 0)
            return groupCompare < 0;
        return QString::compare(a.display(), b.display(), Qt::CaseInsensitive) < 0;
    });
    return hosts;
}

Host HostStore::get(const QString &hostId) const
{
    for (const Host &host : listHosts()) {
        if (host.id == hostId)
            return host;
    }
    throw std::runtime_error(QStringLiteral("主机不存在: %1").arg(hostId).toStdString());
}

QVector<Host> HostStore::find(const QString &query) const
{
    const QVector<Host> hosts = listHosts();
    const QString needle = query.trimmed().toLower();
    if (needle.isEmpty())
        return hosts;

    QVector<Host> matched;
    for (const Host &host : hosts) {
        const QString haystack = QStringList{host.name, host.host, host.username, host.group,
                                             host.tags.join(QLatin1Char(' '))}
                                     .join(QLatin1Char(' '))
                                     .toLower();
        if (haystack.contains(needle))
            matched.append(host);
    }
    return matched;
}

Host HostStore::add(Host host)
{
    host.validate();
    QMutexLocker locker(&g_storeMutex);
    FileLock lock(path_);
    QJsonArray records = readRecords();
    for (const QJsonValue &value : records) {
        if (value.toObject().value(QStringLiteral("id")).toString() == host.id)
            throw std::runtime_error(QStringLiteral("主机 ID 已存在: %1").arg(host.id).toStdString());
    }
    records.append(host.toRecord());
    writeRecords(records);
    return host;
}

Host HostStore::update(Host host)
{
    host.validate();
    QMutexLocker locker(&g_storeMutex);
    FileLock lock(path_);
    QJsonArray records = readRecords();
    bool found = false;
    for (int index = 0; index < records.size(); ++index) {
        QJsonObject record = records.at(index).toObject();
        if (record.value(QStringLiteral("id")).toString() != host.id)
            continue;
        const QString created = record.value(QStringLiteral("created_at")).toString();
        if (!created.isEmpty())
            host.createdAt = created;
        records.replace(index, host.toRecord());
        found = true;
        break;
    }
    if (!found)
        throw std::runtime_error(QStringLiteral("主机不存在: %1").arg(host.id).toStdString());
    writeRecords(records);
    return host;
}

bool HostStore::remove(const QString &hostId)
{
    QMutexLocker locker(&g_storeMutex);
    FileLock lock(path_);
    const QJsonArray records = readRecords();
    QJsonArray remaining;
    bool removed = false;
    for (const QJsonValue &value : records) {
        if (value.toObject().value(QStringLiteral("id")).toString() == hostId) {
            removed = true;
            continue;
        }
        remaining.append(value);
    }
    if (!removed)
        return false;
    writeRecords(remaining);
    return true;
}

} // namespace core
