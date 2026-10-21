#pragma once

#include "core/host.h"
#include "core/settings.h"
#include "core/store.h"
#include "ssh/sshconnection.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QString>

#include <functional>
#include <map>
#include <memory>
#include <mutex>

namespace ssh {

class LocalTunnel;
class ShellSession;

struct ExecResult {
    QString hostId;
    QString hostName;
    QString command;
    int exitCode = -1;
    QString out;
    QString err;
    int durationMs = 0;
    bool timedOut = false;
    bool truncated = false;

    QJsonObject toJson() const;
};

struct SessionInfo {
    QString id;
    QString hostId;
    QString hostName;
    QString serverVersion;
    QString fingerprint;
    qint64 createdAt = 0;
    qint64 lastUsed = 0;

    QJsonObject toJson() const;
};

class SshService {
public:
    explicit SshService(std::shared_ptr<core::HostStore> store);

    void applySettings(const core::Settings &settings);
    core::Settings settings() const;

    QJsonObject testConnection(const QString &hostId, double timeoutSeconds);
    QJsonObject testConnectionHost(const core::Host &host, double timeoutSeconds);

    QJsonObject connect(const QString &hostId);
    bool disconnect(const QString &sessionId);
    void closeAll();
    QJsonArray listSessions();
    QJsonArray listTunnels();
    void cleanupIdle(double maxIdleSeconds = 1800.0);
    void purgeHost(const QString &hostId);

    ExecResult execute(const QString &command, const QString &hostId, const QString &sessionId,
                       double timeoutSeconds);

    QJsonObject sftpList(const QString &hostId, const QString &path);
    QJsonObject sftpRead(const QString &hostId, const QString &path, int maxBytes);
    QJsonObject sftpWrite(const QString &hostId, const QString &path, const QString &content, bool append);
    void sftpMkdir(const QString &hostId, const QString &path);
    int sftpRemove(const QString &hostId, const QString &path, bool recursive);
    QJsonObject sftpUpload(const QString &hostId, const QString &localPath, const QString &remotePath);
    QJsonObject sftpDownload(const QString &hostId, const QString &remotePath, const QString &localPath);

    QJsonObject tunnelStart(const QString &hostId, int localPort, const QString &remoteHost, int remotePort);
    bool tunnelStop(const QString &tunnelId);

    std::shared_ptr<SshConnection> openClient(const core::Host &host, double timeoutSeconds);
    std::shared_ptr<ShellSession> openShell(const QString &hostId, int cols, int rows,
                                            std::function<void(const QByteArray &)> onData = {},
                                            std::function<void()> onClosed = {});

private:
    struct LiveSession {
        SessionInfo info;
        std::shared_ptr<SshConnection> connection;
    };

    int effectiveTimeout(const core::Host &host, double explicitTimeout) const;
    std::shared_ptr<SshConnection> ensureSession(const QString &hostId);
    LiveSession *findSession(const QString &sessionId);
    std::pair<core::Host, std::shared_ptr<SshConnection>> resolve(const QString &hostId,
                                                                 const QString &sessionId);

    std::shared_ptr<core::HostStore> store_;
    mutable std::mutex mutex_;
    std::map<QString, LiveSession> sessions_;
    std::map<QString, std::shared_ptr<LocalTunnel>> tunnels_;
    core::Settings settings_;
};

QString sftpModeString(unsigned long permissions);

} // namespace ssh
