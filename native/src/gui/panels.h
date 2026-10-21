#pragma once

#include "core/host.h"
#include "core/settings.h"
#include "ssh/sshservice.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QString>
#include <QWidget>

#include <memory>
#include <optional>

class QCheckBox;
class QComboBox;
class QLabel;
class QLineEdit;
class QPlainTextEdit;
class QPushButton;
class QSpinBox;
class QTableWidget;

namespace gui {

class TerminalView;
class ShellWorker;

class TerminalPanel : public QWidget {
    Q_OBJECT
public:
    explicit TerminalPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent = nullptr);
    ~TerminalPanel() override;

    void setTargetHost(const std::optional<core::Host> &host);
    void connectHost();
    void disconnectHost();
    void closeSession();
    bool isConnected() const;
    QString connectedHostId() const;

signals:
    void connectionChanged(bool connected, const QString &hostId, const QString &hostName);

private:
    void handleOpened();
    void handleFailed(const QString &message);
    void handleClosed();
    void syncButtons();

    std::shared_ptr<ssh::SshService> service_;
    TerminalView *view_ = nullptr;
    ShellWorker *worker_ = nullptr;
    QLineEdit *hostLabel_ = nullptr;
    QPushButton *connectButton_ = nullptr;
    QPushButton *disconnectButton_ = nullptr;
    QLabel *statusLabel_ = nullptr;
    std::optional<core::Host> host_;
    QString connectedHostId_;
    QString connectedHostName_;
    bool connecting_ = false;
};

class CommandPanel : public QWidget {
    Q_OBJECT
public:
    explicit CommandPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent = nullptr);

    void setHost(const std::optional<core::Host> &host);

private:
    void runCommand();
    void appendHistory(const QString &command);

    std::shared_ptr<ssh::SshService> service_;
    std::optional<core::Host> host_;
    QLabel *hostLabel_ = nullptr;
    QComboBox *commandEdit_ = nullptr;
    QSpinBox *timeoutSpin_ = nullptr;
    QPushButton *runButton_ = nullptr;
    QPlainTextEdit *output_ = nullptr;
    QStringList history_;
};

class SftpPanel : public QWidget {
    Q_OBJECT
public:
    explicit SftpPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent = nullptr);

    void setHost(const std::optional<core::Host> &host);
    void ensureLoaded();

private:
    void refresh();
    void goUp();
    void goInto(const QString &path);
    void upload();
    void download();
    void makeDirectory();
    void removeSelected();
    void applyListing(const QJsonObject &listing);
    void showError(const QString &message);
    void scanDirectory(const QString &path);

    std::shared_ptr<ssh::SshService> service_;
    std::optional<core::Host> host_;
    QString currentPath_ = QStringLiteral(".");
    QJsonArray entries_;
    QLabel *hostLabel_ = nullptr;
    QLineEdit *pathEdit_ = nullptr;
    QTableWidget *table_ = nullptr;
    QLabel *statusLabel_ = nullptr;
    bool loaded_ = false;
    bool busy_ = false;
};

class TunnelPanel : public QWidget {
    Q_OBJECT
public:
    explicit TunnelPanel(std::shared_ptr<ssh::SshService> service, QWidget *parent = nullptr);

    void setHost(const std::optional<core::Host> &host);
    void refresh();

private:
    void startTunnel();
    void stopTunnel();
    void syncButtons();

    std::shared_ptr<ssh::SshService> service_;
    std::optional<core::Host> host_;
    QLabel *hostLabel_ = nullptr;
    QSpinBox *localPort_ = nullptr;
    QLineEdit *remoteHost_ = nullptr;
    QSpinBox *remotePort_ = nullptr;
    QPushButton *startButton_ = nullptr;
    QPushButton *stopButton_ = nullptr;
    QTableWidget *table_ = nullptr;
    QJsonArray tunnels_;
};

class SettingsPanel : public QWidget {
    Q_OBJECT
public:
    explicit SettingsPanel(QWidget *parent = nullptr);

    void load(const core::Settings &settings);
    core::Settings currentSettings() const;
    void setConfirmStatus(const QString &text);
    void setMcpStatus(const QString &text);

signals:
    void settingsSaved(const core::Settings &settings);

private:
    void save();
    void updateHint();
    void refreshSnippet();
    void regenerateToken();
    void copySnippet();

    core::Settings settings_;
    QComboBox *policy_ = nullptr;
    QSpinBox *confirmTimeout_ = nullptr;
    QSpinBox *connectTimeout_ = nullptr;
    QLabel *confirmStatus_ = nullptr;
    QLabel *hint_ = nullptr;
    QCheckBox *mcpEnabled_ = nullptr;
    QSpinBox *mcpPort_ = nullptr;
    QLineEdit *mcpToken_ = nullptr;
    QLabel *mcpStatus_ = nullptr;
    QLabel *saveInfo_ = nullptr;
    QPlainTextEdit *snippet_ = nullptr;
    QLabel *dataDir_ = nullptr;
};

QString formatSize(double bytes);

} // namespace gui
