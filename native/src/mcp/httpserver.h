#pragma once

#include "mcp/protocol.h"

#include <QString>

#include <atomic>
#include <deque>
#include <memory>
#include <mutex>
#include <set>
#include <thread>

namespace mcp {

class McpHttpServer {
public:
    McpHttpServer(std::shared_ptr<ToolBox> toolbox, QString token, int port);
    ~McpHttpServer();

    McpHttpServer(const McpHttpServer &) = delete;
    McpHttpServer &operator=(const McpHttpServer &) = delete;

    int start();
    void stop();

    bool running() const { return running_; }
    int port() const { return port_; }
    QString url() const;
    QString token() const { return token_; }

private:
    void acceptLoop();
    void handleClient(qintptr socket);

    bool hasSession(const QString &sessionId) const;
    QString openSession();
    void closeSession(const QString &sessionId);

    std::shared_ptr<ToolBox> toolbox_;
    std::unique_ptr<McpProtocol> protocol_;
    QString token_;
    int requestedPort_ = 39217;
    std::atomic<int> port_{0};
    qintptr listener_ = -1;
    std::atomic<bool> running_{false};
    std::thread acceptThread_;

    mutable std::mutex sessionMutex_;
    std::set<QString> sessions_;
    std::deque<QString> sessionOrder_;
    static constexpr std::size_t kMaxSessions = 256;
};

} // namespace mcp
