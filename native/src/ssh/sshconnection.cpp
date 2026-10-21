#include "ssh/sshconnection.h"

#include "core/log.h"
#include "core/paths.h"
#include "core/store.h"

#include <QByteArray>
#include <QDir>
#include <QFile>
#include <QFileInfo>

#include <winsock2.h>
#include <ws2tcpip.h>

#include <libssh2.h>

#include <bcrypt.h>

#include <atomic>
#include <cstring>

namespace ssh {

namespace {

void ensureWinsock()
{
    static std::once_flag once;
    std::call_once(once, [] {
        WSADATA data;
        WSAStartup(MAKEWORD(2, 2), &data);
    });
}

QString winsockError(int code)
{
    wchar_t *buffer = nullptr;
    const DWORD length = FormatMessageW(
        FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        nullptr, static_cast<DWORD>(code), 0, reinterpret_cast<wchar_t *>(&buffer), 0, nullptr);
    QString text;
    if (length && buffer) {
        text = QString::fromWCharArray(buffer, static_cast<int>(length)).trimmed();
        LocalFree(buffer);
    }
    if (text.isEmpty())
        text = QStringLiteral("socket error %1").arg(code);
    return text;
}

qintptr tcpConnect(const QString &hostName, quint16 port, int timeoutMs)
{
    ensureWinsock();
    addrinfo hints{};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_protocol = IPPROTO_TCP;

    addrinfo *results = nullptr;
    const QByteArray hostBytes = hostName.toUtf8();
    const QByteArray portBytes = QByteArray::number(port);
    const int resolved = getaddrinfo(hostBytes.constData(), portBytes.constData(), &hints, &results);
    if (resolved != 0)
        throw SshError(QStringLiteral("无法解析主机 %1（getaddrinfo 错误 %2）")
                           .arg(hostName)
                           .arg(resolved));

    qintptr connected = -1;
    QString lastMessage;
    for (addrinfo *entry = results; entry != nullptr; entry = entry->ai_next) {
        SOCKET sock = ::socket(entry->ai_family, entry->ai_socktype, entry->ai_protocol);
        if (sock == INVALID_SOCKET) {
            lastMessage = winsockError(WSAGetLastError());
            continue;
        }

        u_long nonBlocking = 1;
        ioctlsocket(sock, FIONBIO, &nonBlocking);

        const int rc = ::connect(sock, entry->ai_addr, static_cast<int>(entry->ai_addrlen));
        bool ok = rc == 0;
        if (!ok && WSAGetLastError() == WSAEWOULDBLOCK) {
            fd_set writeSet;
            FD_ZERO(&writeSet);
            FD_SET(sock, &writeSet);
            timeval timeout{};
            timeout.tv_sec = timeoutMs / 1000;
            timeout.tv_usec = (timeoutMs % 1000) * 1000;
            const int ready = select(0, nullptr, &writeSet, nullptr, &timeout);
            if (ready > 0) {
                int socketError = 0;
                int length = sizeof(socketError);
                getsockopt(sock, SOL_SOCKET, SO_ERROR, reinterpret_cast<char *>(&socketError), &length);
                ok = socketError == 0;
                if (!ok)
                    lastMessage = winsockError(socketError);
            } else if (ready == 0) {
                lastMessage = QStringLiteral("连接超时");
            } else {
                lastMessage = winsockError(WSAGetLastError());
            }
        } else if (!ok) {
            lastMessage = winsockError(WSAGetLastError());
        }

        if (ok) {
            u_long blocking = 0;
            ioctlsocket(sock, FIONBIO, &blocking);
            DWORD noDelay = 1;
            setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char *>(&noDelay), sizeof(noDelay));
            connected = static_cast<qintptr>(sock);
            break;
        }
        closesocket(sock);
    }
    freeaddrinfo(results);
    if (connected < 0) {
        throw SshError(QStringLiteral("连接失败（%1:%2）：%3")
                           .arg(hostName)
                           .arg(port)
                           .arg(lastMessage.isEmpty() ? QStringLiteral("无法建立 TCP 连接") : lastMessage));
    }
    return connected;
}

QString sha256Fingerprint(const char *key, size_t length)
{
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    QByteArray digest(32, '\0');
    NTSTATUS status = BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0);
    if (status >= 0)
        status = BCryptCreateHash(algorithm, &hash, nullptr, 0, nullptr, 0, 0);
    if (status >= 0)
        status = BCryptHashData(hash, reinterpret_cast<PUCHAR>(const_cast<char *>(key)),
                                static_cast<ULONG>(length), 0);
    if (status >= 0)
        status = BCryptFinishHash(hash, reinterpret_cast<PUCHAR>(digest.data()), 32, 0);
    if (hash)
        BCryptDestroyHash(hash);
    if (algorithm)
        BCryptCloseAlgorithmProvider(algorithm, 0);
    if (status < 0)
        return QString();

    QString encoded = QString::fromLatin1(digest.toBase64());
    while (encoded.endsWith(QLatin1Char('=')))
        encoded.chop(1);
    return QStringLiteral("SHA256:") + encoded;
}

int knownHostKeyType(int hostKeyType)
{
    switch (hostKeyType) {
    case LIBSSH2_HOSTKEY_TYPE_RSA:
        return LIBSSH2_KNOWNHOST_KEY_SSHRSA;
    case LIBSSH2_HOSTKEY_TYPE_DSS:
        return LIBSSH2_KNOWNHOST_KEY_SSHDSS;
    case LIBSSH2_HOSTKEY_TYPE_ECDSA_256:
        return LIBSSH2_KNOWNHOST_KEY_ECDSA_256;
    case LIBSSH2_HOSTKEY_TYPE_ECDSA_384:
        return LIBSSH2_KNOWNHOST_KEY_ECDSA_384;
    case LIBSSH2_HOSTKEY_TYPE_ECDSA_521:
        return LIBSSH2_KNOWNHOST_KEY_ECDSA_521;
#ifdef LIBSSH2_HOSTKEY_TYPE_ED25519
    case LIBSSH2_HOSTKEY_TYPE_ED25519:
        return LIBSSH2_KNOWNHOST_KEY_ED25519;
#endif
    default:
        return LIBSSH2_KNOWNHOST_KEY_UNKNOWN;
    }
}

QString knownHostsEntryName(const core::Host &host)
{
    if (host.port == 22)
        return host.host;
    return QStringLiteral("[%1]:%2").arg(host.host).arg(host.port);
}

void verifyHostKey(LIBSSH2_SESSION *session, const core::Host &host, const char *key, size_t keyLength,
                   int keyType)
{
    const QString knownPath = core::knownHostsFile();
    const bool exists = QFile::exists(knownPath);
    LIBSSH2_KNOWNHOSTS *knownHosts = libssh2_knownhost_init(session);
    if (!knownHosts)
        throw SshError(QStringLiteral("初始化 known_hosts 失败"));

    auto cleanup = [&] {
        if (knownHosts)
            libssh2_knownhost_free(knownHosts);
        knownHosts = nullptr;
    };

    if (exists) {
        const QByteArray native = QDir::toNativeSeparators(knownPath).toUtf8();
        const int parsed = libssh2_knownhost_readfile(knownHosts, native.constData(),
                                                      LIBSSH2_KNOWNHOST_FILE_OPENSSH);
        if (parsed < 0) {
            cleanup();
            throw SshError(QStringLiteral("known_hosts 无法读取（%1），已拒绝连接以避免盲信任").arg(knownPath));
        }
    }

    const QByteArray entryName = knownHostsEntryName(host).toUtf8();
    struct libssh2_knownhost *entry = nullptr;
    const int check = libssh2_knownhost_checkp(knownHosts, entryName.constData(), host.port, key, keyLength,
                                               LIBSSH2_KNOWNHOST_TYPE_PLAIN | LIBSSH2_KNOWNHOST_KEYENC_RAW,
                                               &entry);
    if (check == LIBSSH2_KNOWNHOST_CHECK_MISMATCH) {
        cleanup();
        throw SshError(QStringLiteral("主机密钥与 known_hosts 记录不一致，可能存在中间人风险，已中止连接"));
    }
    if (check == LIBSSH2_KNOWNHOST_CHECK_MATCH) {
        cleanup();
        return;
    }

    const QByteArray base64 = QByteArray(key, static_cast<int>(keyLength)).toBase64();
    const QByteArray comment = QStringLiteral("added by causeway").toUtf8();
    const int mask = LIBSSH2_KNOWNHOST_TYPE_PLAIN | LIBSSH2_KNOWNHOST_KEYENC_BASE64
        | knownHostKeyType(keyType);
    const int added = libssh2_knownhost_addc(knownHosts, entryName.constData(), nullptr, base64.constData(),
                                             static_cast<size_t>(base64.size()), comment.constData(),
                                             static_cast<size_t>(comment.size()), mask, nullptr);
    if (added < 0) {
        cleanup();
        core::logWarning(QStringLiteral("写入 known_hosts 失败，本次连接继续（TOFU）"));
        return;
    }

    try {
        core::ensureAppDir();
        core::FileLock lock(knownPath);
        const QByteArray native = QDir::toNativeSeparators(knownPath).toUtf8();
        if (libssh2_knownhost_writefile(knownHosts, native.constData(), LIBSSH2_KNOWNHOST_FILE_OPENSSH) < 0)
            core::logWarning(QStringLiteral("known_hosts 写入失败: %1").arg(knownPath));
    } catch (const std::exception &error) {
        core::logWarning(QStringLiteral("known_hosts 写入异常: %1").arg(QString::fromUtf8(error.what())));
    }
    cleanup();
}

QString hostKeyProblem(LIBSSH2_SESSION *session)
{
    char *message = nullptr;
    int length = 0;
    const int code = libssh2_session_last_error(session, &message, &length, 0);
    const QString text = message ? QString::fromUtf8(message, length) : QStringLiteral("未知错误");
    return QStringLiteral("%1（%2）").arg(text).arg(code);
}

} // namespace

std::shared_ptr<SshConnection> SshConnection::open(const core::Host &host, int timeoutSeconds)
{
    static std::once_flag initOnce;
    std::call_once(initOnce, [] { libssh2_init(0); });

    const int timeoutMs = timeoutSeconds > 0 ? timeoutSeconds * 1000 : 15000;
    auto connection = std::shared_ptr<SshConnection>(new SshConnection());
    connection->host_ = host;
    connection->socket_ = tcpConnect(host.host, static_cast<quint16>(host.port), timeoutMs);

    connection->session_ = libssh2_session_init();
    if (!connection->session_) {
        connection->close();
        throw SshError(QStringLiteral("初始化 SSH 会话失败"));
    }
    libssh2_session_set_blocking(connection->session_, 1);
    libssh2_session_set_timeout(connection->session_, static_cast<long>(timeoutMs));

    if (libssh2_session_handshake(connection->session_, static_cast<libssh2_socket_t>(connection->socket_)) != 0) {
        const QString problem = hostKeyProblem(connection->session_);
        connection->close();
        throw SshError(QStringLiteral("SSH 握手失败（%1）：%2").arg(host.endpoint(), problem));
    }

    const char *banner = libssh2_session_banner_get(connection->session_);
    connection->serverVersion_ = banner ? QString::fromLatin1(banner) : QString();

    size_t keyLength = 0;
    int keyType = 0;
    const char *hostKey = libssh2_session_hostkey(connection->session_, &keyLength, &keyType);
    if (!hostKey) {
        connection->close();
        throw SshError(QStringLiteral("无法获取主机密钥"));
    }
    connection->fingerprint_ = sha256Fingerprint(hostKey, keyLength);
    try {
        verifyHostKey(connection->session_, host, hostKey, keyLength, keyType);
    } catch (...) {
        connection->close();
        throw;
    }

    const QByteArray user = host.username.toUtf8();
    int authResult = LIBSSH2_ERROR_AUTHENTICATION_FAILED;
    if (host.authType == QLatin1String(core::kAuthKey)) {
        const QString expanded = core::expandUser(host.keyPath);
        if (!QFileInfo(expanded).isFile()) {
            connection->close();
            throw SshError(QStringLiteral("私钥文件不存在: %1").arg(expanded));
        }
        const QByteArray keyPath = expanded.toUtf8();
        const QByteArray passphrase = host.passphrase.toUtf8();
        authResult = libssh2_userauth_publickey_fromfile_ex(
            connection->session_, user.constData(), static_cast<unsigned int>(user.size()), nullptr,
            keyPath.constData(), passphrase.isEmpty() ? nullptr : passphrase.constData());
        if (authResult != 0 && !host.password.isEmpty()) {
            const QByteArray password = host.password.toUtf8();
            authResult = libssh2_userauth_password_ex(
                connection->session_, user.constData(), static_cast<unsigned int>(user.size()),
                password.constData(), static_cast<unsigned int>(password.size()), nullptr);
        }
    } else {
        const QByteArray password = host.password.toUtf8();
        authResult = libssh2_userauth_password_ex(
            connection->session_, user.constData(), static_cast<unsigned int>(user.size()),
            password.constData(), static_cast<unsigned int>(password.size()), nullptr);
    }

    if (authResult != 0 || !libssh2_userauth_authenticated(connection->session_)) {
        const QString problem = hostKeyProblem(connection->session_);
        connection->close();
        throw SshError(QStringLiteral("认证失败（%1）：%2").arg(host.endpoint(), problem));
    }
    return connection;
}

SshConnection::~SshConnection()
{
    close();
}

void SshConnection::close()
{
    closed_ = true;
    if (session_) {
        libssh2_session_disconnect_ex(session_, SSH_DISCONNECT_BY_APPLICATION, "bye", "");
        libssh2_session_free(session_);
        session_ = nullptr;
    }
    if (socket_ >= 0) {
        closesocket(static_cast<SOCKET>(socket_));
        socket_ = -1;
    }
}

bool SshConnection::alive() const
{
    if (!session_ || closed_)
        return false;
    fd_set readSet;
    FD_ZERO(&readSet);
    FD_SET(static_cast<SOCKET>(socket_), &readSet);
    timeval timeout{0, 0};
    const int ready = select(0, &readSet, nullptr, nullptr, &timeout);
    if (ready <= 0)
        return true;
    char probe = 0;
    const int received = recv(static_cast<SOCKET>(socket_), &probe, 1, MSG_PEEK);
    if (received == 0)
        return false;
    if (received == SOCKET_ERROR)
        return WSAGetLastError() == WSAEWOULDBLOCK;
    return true;
}

QString SshConnection::lastError() const
{
    if (!session_)
        return QStringLiteral("会话已关闭");
    return hostKeyProblem(session_);
}

void SshConnection::setTimeout(int milliseconds)
{
    if (session_)
        libssh2_session_set_timeout(session_, static_cast<long>(milliseconds));
}

} // namespace ssh
