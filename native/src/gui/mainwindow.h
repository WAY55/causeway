#pragma once

#include "core/settings.h"
#include "mcp/httpserver.h"
#include "ssh/sshservice.h"

#include <QMainWindow>
#include <QString>

#include <memory>
#include <optional>

class QLabel;
class QTabWidget;

namespace gui {

class CommandPanel;
class HostListPanel;
class SftpPanel;
class SettingsPanel;
class TerminalPanel;
class TunnelPanel;

class MainWindow : public QMainWindow {
    Q_OBJECT
public:
    explicit MainWindow(QWidget *parent = nullptr);
    ~MainWindow() override;

    void shutdown();

protected:
    void showEvent(QShowEvent *event) override;
    void closeEvent(QCloseEvent *event) override;

public:

public slots:
    Q_INVOKABLE QString confirmOperation(const QString &action, const QString &detailJson,
                                         int timeoutSeconds);

private:
    void buildUi();
    void wireSignals();
    void ensureVisibleOnScreen();
    void applyMcpSettings(const core::Settings &settings);
    void onHostSelected(const QString &hostId);
    void onConnectionChanged(bool connected, const QString &hostId, const QString &hostName);
    void onSettingsSaved(const core::Settings &settings);
    void newHost();
    void editHost();
    void deleteHost();
    void connectSelected();
    void disconnectSelected();
    void handleTabChanged(int index);

    std::shared_ptr<core::HostStore> store_;
    std::shared_ptr<ssh::SshService> service_;

    HostListPanel *hosts_ = nullptr;
    TerminalPanel *terminal_ = nullptr;
    CommandPanel *command_ = nullptr;
    SftpPanel *sftp_ = nullptr;
    TunnelPanel *tunnels_ = nullptr;
    SettingsPanel *settings_ = nullptr;
    QTabWidget *tabs_ = nullptr;

    QLabel *targetLabel_ = nullptr;
    QLabel *statusLabel_ = nullptr;
    QLabel *mcpLabel_ = nullptr;
    QLabel *confirmLabel_ = nullptr;

    std::optional<core::Host> currentHost_;
    std::unique_ptr<mcp::McpHttpServer> mcpServer_;
    QString mcpKey_;
    bool geometryChecked_ = false;
};

} // namespace gui
