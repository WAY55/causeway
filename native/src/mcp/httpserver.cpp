#include "mcp/httpserver.h"

#include "core/log.h"
#include "core/paths.h"

#include <QJsonDocument>
#include <QList>
#include <QMap>
#include <QRandomGenerator>

#include <winsock2.h>
#include <ws2tcpip.h>

#include <algorithm>
#include <vector>

namespace mcp {

namespace {

constexpr int kMaxBodyBytes = 4000000;
constexpr int kReadTimeoutMs = 30000;

QString statusText(int status)
{
    switch (status) {
    case 200:
        return QStringLiteral("OK");
    case 202:
        return QStringLiteral("Accepted");
    case 400:
        return QStringLiteral("Bad Request");
    case 401:
        return QStringLiteral("Unauthorized");
    case 403:
        return QStringLiteral("Forbidden");
    case 404:
        return QStringLiteral("Not Found");
    case 405:
        return QStringLiteral("Method Not Allowed");
    case 415:
        return QStringLiteral("Unsupported Media Type");
    default:
        return QStringLiteral("Error");
    }
}

bool waitReadable(qintptr socket, int timeoutMs)
{
    fd_set readSet;
    FD_ZERO(&readSet);
    FD_SET(static_cast<SOCKET>(socket), &readSet);
    timeval timeout{};
    timeout.tv_sec = timeoutMs / 1000;
    timeout.tv_usec = (timeoutMs % 1000) * 1000;
    return select(0, &readSet, nullptr, nullptr, &timeout) > 0;
}

bool sendAll(qintptr socket, const QByteArray &data)
{
    int offset = 0;
    while (offset < data.size()) {
        const int written = send(static_cast<SOCKET>(socket), data.constData() + offset,
                                 data.size() - offset, 0);
        if (written > 0) {
            offset += written;
            continue;
        }
        if (written == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) {
            fd_set writeSet;
            FD_ZERO(&writeSet);
            FD_SET(static_cast<SOCKET>(socket), &writeSet);
            timeval timeout{0, 100000};
            if (select(0, nullptr, &writeSet, nullptr, &timeout) <= 0)
                return false;
            continue;
        }
        return false;
    }
    return true;
}

bool secureEquals(const QByteArray &left, const QByteArray &right)
{
    if (left.size() != right.size())
        return false;
    unsigned char diff = 0;
    for (int index = 0; index < left.size(); ++index)
        diff |= static_cast<unsigned char>(left.at(index) ^ right.at(index));
    return diff == 0;
}

QJsonObject jsonError(const QJsonValue &id, int code, const QString &message)
{
    QJsonObject error;
    error.insert(QStringLiteral("code"), code);
    error.insert(QStringLiteral("message"), message);

    QJsonObject response;
    response.insert(QStringLiteral("jsonrpc"), QStringLiteral("2.0"));
    response.insert(QStringLiteral("id"), id);
    response.insert(QStringLiteral("error"), error);
    return response;
}

QByteArray buildResponse(int status, const QByteArray &body, const QString &contentType,
                         const QMap<QString, QString> &extraHeaders = {})
{
    QByteArray response;
    response += QStringLiteral("HTTP/1.1 %1 %2\r\n").arg(status).arg(statusText(status)).toUtf8();
    response += "Server: causeway/1.0\r\n";
    if (!contentType.isEmpty())
        response += QStringLiteral("Content-Type: %1\r\n").arg(contentType).toUtf8();
    response += QStringLiteral("Content-Length: %1\r\n").arg(body.size()).toUtf8();
    for (auto it = extraHeaders.constBegin(); it != extraHeaders.constEnd(); ++it)
        response += QStringLiteral("%1: %2\r\n").arg(it.key(), it.value()).toUtf8();
    response += "Connection: keep-alive\r\n\r\n";
    response += body;
    return response;
}

} // namespace

McpHttpServer::McpHttpServer(std::shared_ptr<ToolBox> toolbox, QString token, int port)
    : toolbox_(std::move(toolbox)),
      protocol_(std::make_unique<McpProtocol>(toolbox_)),
      token_(std::move(token)),
      requestedPort_(port)
{
}

McpHttpServer::~McpHttpServer()
{
    stop();
}

QString McpHttpServer::url() const
{
    return QStringLiteral("http://127.0.0.1:%1/mcp").arg(port_);
}

int McpHttpServer::start()
{
    if (running_)
        return port_;

    WSADATA data;
    WSAStartup(MAKEWORD(2, 2), &data);

    SOCKET listener = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (listener == INVALID_SOCKET)
        throw std::runtime_error(QStringLiteral("无法创建监听套接字").toStdString());

    BOOL exclusive = TRUE;
    setsockopt(listener, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, reinterpret_cast<const char *>(&exclusive),
               sizeof(exclusive));

    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(static_cast<u_short>(requestedPort_));
    if (bind(listener, reinterpret_cast<sockaddr *>(&address), sizeof(address)) == SOCKET_ERROR) {
        const int error = WSAGetLastError();
        closesocket(listener);
        throw std::runtime_error(QStringLiteral("无法监听 127.0.0.1:%1（错误 %2）")
                                     .arg(requestedPort_)
                                     .arg(error)
                                     .toStdString());
    }
    if (listen(listener, SOMAXCONN) == SOCKET_ERROR) {
        closesocket(listener);
        throw std::runtime_error(QStringLiteral("监听失败").toStdString());
    }

    int boundPort = requestedPort_;
    int length = sizeof(address);
    if (getsockname(listener, reinterpret_cast<sockaddr *>(&address), &length) == 0)
        boundPort = ntohs(address.sin_port);

    port_ = boundPort;
    listener_ = static_cast<qintptr>(listener);
    running_ = true;
    acceptThread_ = std::thread([this] { acceptLoop(); });
    core::logInfo(QStringLiteral("MCP HTTP 服务监听 %1").arg(url()));
    return port_;
}

void McpHttpServer::stop()
{
    if (!running_)
        return;
    running_ = false;
    if (listener_ >= 0) {
        shutdown(static_cast<SOCKET>(listener_), SD_BOTH);
        closesocket(static_cast<SOCKET>(listener_));
        listener_ = -1;
    }
    if (acceptThread_.joinable())
        acceptThread_.join();
    port_ = 0;
    core::logInfo(QStringLiteral("MCP HTTP 服务已停止"));
}

QString McpHttpServer::openSession()
{
    QString sessionId;
    const QString alphabet =
        QStringLiteral("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_");
    for (int index = 0; index < 24; ++index)
        sessionId.append(alphabet.at(QRandomGenerator::global()->bounded(alphabet.size())));
    std::lock_guard<std::mutex> guard(sessionMutex_);
    sessions_.insert(sessionId);
    sessionOrder_.push_back(sessionId);
    while (sessionOrder_.size() > kMaxSessions) {
        const QString expired = sessionOrder_.front();
        sessionOrder_.pop_front();
        sessions_.erase(expired);
    }
    return sessionId;
}

bool McpHttpServer::hasSession(const QString &sessionId) const
{
    if (sessionId.isEmpty())
        return false;
    std::lock_guard<std::mutex> guard(sessionMutex_);
    return sessions_.count(sessionId) > 0;
}

void McpHttpServer::closeSession(const QString &sessionId)
{
    std::lock_guard<std::mutex> guard(sessionMutex_);
    sessions_.erase(sessionId);
    for (auto it = sessionOrder_.begin(); it != sessionOrder_.end(); ++it) {
        if (*it == sessionId) {
            sessionOrder_.erase(it);
            break;
        }
    }
}

void McpHttpServer::acceptLoop()
{
    while (running_) {
        if (!waitReadable(listener_, 200))
            continue;
        sockaddr_in clientAddress{};
        int addressLength = sizeof(clientAddress);
        SOCKET client = accept(listener_, reinterpret_cast<sockaddr *>(&clientAddress), &addressLength);
        if (client == INVALID_SOCKET)
            continue;
        const qintptr clientHandle = static_cast<qintptr>(client);
        std::thread([this, clientHandle] { handleClient(clientHandle); }).detach();
    }
}

void McpHttpServer::handleClient(qintptr socket)
{
    QByteArray buffer;
    const SOCKET client = static_cast<SOCKET>(socket);
    DWORD noDelay = 1;
    setsockopt(client, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char *>(&noDelay), sizeof(noDelay));

    auto respond = [&](const QByteArray &payload) { return sendAll(socket, payload); };

    while (running_) {
        int headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
            if (!waitReadable(socket, kReadTimeoutMs))
                break;
            char chunk[8192];
            const int received = recv(client, chunk, sizeof(chunk), 0);
            if (received <= 0)
                break;
            buffer.append(chunk, received);
            if (buffer.size() > kMaxBodyBytes + 65536)
                break;
            continue;
        }

        const QByteArray headerBlock = buffer.left(headerEnd);
        const QList<QByteArray> headerLines = headerBlock.split('\n');
        if (headerLines.isEmpty())
            break;
        const QList<QByteArray> requestLine = headerLines.first().trimmed().split(' ');
        if (requestLine.size() < 2)
            break;
        const QByteArray method = requestLine.at(0).trimmed().toUpper();
        const QByteArray path = requestLine.at(1).trimmed();

        QMap<QString, QString> headers;
        for (int index = 1; index < headerLines.size(); ++index) {
            const QByteArray line = headerLines.at(index).trimmed();
            const int colon = line.indexOf(':');
            if (colon <= 0)
                continue;
            headers.insert(QString::fromUtf8(line.left(colon)).trimmed().toLower(),
                           QString::fromUtf8(line.mid(colon + 1)).trimmed());
        }

        int contentLength = headers.value(QStringLiteral("content-length"), QStringLiteral("0")).toInt();
        buffer.remove(0, headerEnd + 4);
        while (buffer.size() < contentLength) {
            char chunk[8192];
            if (!waitReadable(socket, kReadTimeoutMs))
                break;
            const int received = recv(client, chunk, sizeof(chunk), 0);
            if (received <= 0)
                break;
            buffer.append(chunk, received);
        }
        QByteArray body = buffer.left(contentLength);
        buffer.remove(0, contentLength);

        const QString requestPath = QString::fromUtf8(path).split(QLatin1Char('?')).first();
        QString normalizedPath = requestPath;
        if (normalizedPath.size() > 1 && normalizedPath.endsWith(QLatin1Char('/')))
            normalizedPath.chop(1);
        const bool pathOk = normalizedPath == QLatin1String("/mcp");
        if (!pathOk) {
            respond(buildResponse(404, QJsonDocument(jsonError(QJsonValue(), -32601, QStringLiteral("not found")))
                                           .toJson(QJsonDocument::Compact),
                                  QStringLiteral("application/json; charset=utf-8")));
            break;
        }

        const QString origin = headers.value(QStringLiteral("origin"));
        const bool originOk = origin.isEmpty() || origin.startsWith(QLatin1String("http://127.0.0.1"))
            || origin.startsWith(QLatin1String("http://localhost"));

        if (method == QByteArrayLiteral("POST")) {
            if (!originOk) {
                respond(buildResponse(403, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                                  QStringLiteral("forbidden origin")))
                                               .toJson(QJsonDocument::Compact),
                                      QStringLiteral("application/json; charset=utf-8")));
                break;
            }
            const QString authorization = headers.value(QStringLiteral("authorization"));
            const bool authOk = token_.isEmpty()
                || (authorization.toLower().startsWith(QLatin1String("bearer "))
                    && secureEquals(authorization.mid(7).trimmed().toUtf8(), token_.toUtf8()));
            if (!authOk) {
                QMap<QString, QString> extra;
                extra.insert(QStringLiteral("WWW-Authenticate"), QStringLiteral("Bearer realm=\"causeway\""));
                respond(buildResponse(401, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                                  QStringLiteral("invalid token")))
                                               .toJson(QJsonDocument::Compact),
                                      QStringLiteral("application/json; charset=utf-8"), extra));
                break;
            }

            const QString contentType =
                headers.value(QStringLiteral("content-type")).split(QLatin1Char(';')).first().trimmed().toLower();
            if (contentType != QLatin1String("application/json")) {
                respond(buildResponse(415, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                                  QStringLiteral("Content-Type must be application/json")))
                                               .toJson(QJsonDocument::Compact),
                                      QStringLiteral("application/json; charset=utf-8")));
                break;
            }
            if (contentLength <= 0 || contentLength > kMaxBodyBytes) {
                respond(buildResponse(400, QJsonDocument(jsonError(QJsonValue(), -32700,
                                                                  QStringLiteral("invalid Content-Length")))
                                               .toJson(QJsonDocument::Compact),
                                      QStringLiteral("application/json; charset=utf-8")));
                break;
            }

            QJsonParseError parseError{};
            const QJsonDocument document = QJsonDocument::fromJson(body, &parseError);
            if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
                respond(buildResponse(400, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                                  QStringLiteral("JSON 解析失败")))
                                               .toJson(QJsonDocument::Compact),
                                      QStringLiteral("application/json; charset=utf-8")));
                break;
            }

            const QJsonObject message = document.object();
            const QString rpcMethod = message.value(QStringLiteral("method")).toString();
            const QString sessionId = headers.value(QStringLiteral("mcp-session-id"));
            // 会话号只用于兼容客户端的会话概念，本服务每次请求都是无状态的：
            // 带了过期会话号（例如程序重启后沿用旧值）只记一条警告，不阻断请求，
            // 避免客户端因 4xx 报“缺少有效会话”而整体不可用。
            // 同时在响应头回写一个新会话号，让客户端自愈，不再反复携带旧值。
            std::optional<QString> renewedSession;
            if (!sessionId.isEmpty() && !hasSession(sessionId)) {
                core::logWarning(QStringLiteral("MCP 收到未登记的会话号（%1），按无状态请求处理并换发新会话: %2")
                                     .arg(sessionId, rpcMethod));
                renewedSession = openSession();
            }

            std::optional<QJsonObject> response;
            try {
                response = protocol_->handle(message);
            } catch (const std::exception &error) {
                response = jsonError(message.value(QStringLiteral("id")), -32603,
                                     QStringLiteral("内部错误: %1").arg(QString::fromUtf8(error.what())));
            }

            if (!response.has_value()) {
                QMap<QString, QString> extra;
                if (renewedSession.has_value())
                    extra.insert(QStringLiteral("Mcp-Session-Id"), *renewedSession);
                respond(buildResponse(202, QByteArray(), QString(), extra));
                continue;
            }

            QMap<QString, QString> extra;
            if (rpcMethod == QLatin1String("initialize") && response->contains(QStringLiteral("result"))
                && !renewedSession.has_value())
                renewedSession = openSession();
            if (renewedSession.has_value())
                extra.insert(QStringLiteral("Mcp-Session-Id"), *renewedSession);
            const QByteArray payload = QJsonDocument(*response).toJson(QJsonDocument::Compact);
            respond(buildResponse(200, payload, QStringLiteral("application/json; charset=utf-8"), extra));
            continue;
        }

        if (method == QByteArrayLiteral("GET")) {
            const QString authorization = headers.value(QStringLiteral("authorization"));
            const bool authOk = token_.isEmpty()
                || (authorization.toLower().startsWith(QLatin1String("bearer "))
                    && secureEquals(authorization.mid(7).trimmed().toUtf8(), token_.toUtf8()));
            if (!authOk) {
                QMap<QString, QString> extra;
                extra.insert(QStringLiteral("WWW-Authenticate"), QStringLiteral("Bearer realm=\"causeway\""));
                respond(buildResponse(401, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                                  QStringLiteral("invalid token")))
                                               .toJson(QJsonDocument::Compact),
                                      QStringLiteral("application/json; charset=utf-8"), extra));
                break;
            }
            QMap<QString, QString> extra;
            extra.insert(QStringLiteral("Allow"), QStringLiteral("POST, DELETE"));
            respond(buildResponse(405, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                              QStringLiteral("SSE stream not supported")))
                                           .toJson(QJsonDocument::Compact),
                                  QStringLiteral("application/json; charset=utf-8"), extra));
            continue;
        }

        if (method == QByteArrayLiteral("DELETE")) {
            const QString authorization = headers.value(QStringLiteral("authorization"));
            const bool authOk = token_.isEmpty()
                || (authorization.toLower().startsWith(QLatin1String("bearer "))
                    && secureEquals(authorization.mid(7).trimmed().toUtf8(), token_.toUtf8()));
            if (!originOk || !authOk) {
                QMap<QString, QString> extra;
                extra.insert(QStringLiteral("WWW-Authenticate"), QStringLiteral("Bearer realm=\"causeway\""));
                respond(buildResponse(401, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                                  QStringLiteral("invalid token")))
                                               .toJson(QJsonDocument::Compact),
                                      QStringLiteral("application/json; charset=utf-8"), extra));
                break;
            }
            closeSession(headers.value(QStringLiteral("mcp-session-id")));
            respond(buildResponse(200, QByteArray(), QString()));
            continue;
        }

        if (method == QByteArrayLiteral("OPTIONS")) {
            QMap<QString, QString> extra;
            extra.insert(QStringLiteral("Allow"), QStringLiteral("POST, DELETE"));
            respond(buildResponse(405, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                              QStringLiteral("CORS not supported")))
                                           .toJson(QJsonDocument::Compact),
                                  QStringLiteral("application/json; charset=utf-8"), extra));
            continue;
        }

        respond(buildResponse(405, QJsonDocument(jsonError(QJsonValue(), -32600,
                                                          QStringLiteral("method not allowed")))
                                       .toJson(QJsonDocument::Compact),
                              QStringLiteral("application/json; charset=utf-8")));
        break;
    }

    shutdown(client, SD_BOTH);
    closesocket(client);
}

} // namespace mcp
