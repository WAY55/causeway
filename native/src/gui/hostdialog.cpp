#include "gui/hostdialog.h"

#include "core/paths.h"
#include "gui/async.h"

#include <QCheckBox>
#include <QComboBox>
#include <QDialogButtonBox>
#include <QDir>
#include <QFileDialog>
#include <QFormLayout>
#include <QGroupBox>
#include <QHBoxLayout>
#include <QJsonObject>
#include <QLabel>
#include <QLineEdit>
#include <QMessageBox>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QSpinBox>
#include <QVBoxLayout>

namespace gui {

HostDialog::HostDialog(std::shared_ptr<ssh::SshService> service,
                       const std::optional<core::Host> &existing, QWidget *parent)
    : QDialog(parent), service_(std::move(service)), existing_(existing)
{
    setWindowTitle(existing.has_value() ? QStringLiteral("编辑主机") : QStringLiteral("新建主机"));
    setMinimumWidth(540);
    buildUi();
    fill(existing);
    syncAuthFields();
}

void HostDialog::buildUi()
{
    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(18, 16, 18, 14);
    layout->setSpacing(12);

    auto *basic = new QGroupBox(QStringLiteral("连接信息"));
    auto *basicForm = new QFormLayout(basic);
    basicForm->setLabelAlignment(Qt::AlignRight | Qt::AlignVCenter);
    basicForm->setHorizontalSpacing(12);
    basicForm->setVerticalSpacing(8);

    name_ = new QLineEdit();
    name_->setPlaceholderText(QStringLiteral("例如：生产 Web-01（留空则使用主机地址）"));
    host_ = new QLineEdit();
    host_->setPlaceholderText(QStringLiteral("IP 或域名"));
    port_ = new QSpinBox();
    port_->setRange(1, 65535);
    port_->setValue(22);
    port_->setFixedWidth(110);
    username_ = new QLineEdit();
    username_->setPlaceholderText(QStringLiteral("登录用户名"));

    auto *endpoint = new QWidget();
    auto *endpointRow = new QHBoxLayout(endpoint);
    endpointRow->setContentsMargins(0, 0, 0, 0);
    endpointRow->setSpacing(8);
    endpointRow->addWidget(host_, 1);
    endpointRow->addWidget(new QLabel(QStringLiteral("端口")));
    endpointRow->addWidget(port_);

    basicForm->addRow(QStringLiteral("名称"), name_);
    basicForm->addRow(QStringLiteral("主机"), endpoint);
    basicForm->addRow(QStringLiteral("用户名"), username_);
    layout->addWidget(basic);

    auto *auth = new QGroupBox(QStringLiteral("认证"));
    auto *authForm = new QFormLayout(auth);
    authForm->setLabelAlignment(Qt::AlignRight | Qt::AlignVCenter);
    authForm->setHorizontalSpacing(12);
    authForm->setVerticalSpacing(8);

    authType_ = new QComboBox();
    authType_->addItem(QStringLiteral("口令认证"), QString::fromLatin1(core::kAuthPassword));
    authType_->addItem(QStringLiteral("私钥认证"), QString::fromLatin1(core::kAuthKey));

    password_ = new QLineEdit();
    password_->setEchoMode(QLineEdit::Password);
    clearPassword_ = new QCheckBox(QStringLiteral("清除已保存的口令"));
    clearPassword_->setVisible(false);

    keyPath_ = new QLineEdit();
    keyPath_->setPlaceholderText(QStringLiteral("例如：C:\\Users\\you\\.ssh\\id_ed25519"));
    browseButton_ = new QPushButton(QStringLiteral("浏览…"));
    auto *keyRow = new QWidget();
    auto *keyRowLayout = new QHBoxLayout(keyRow);
    keyRowLayout->setContentsMargins(0, 0, 0, 0);
    keyRowLayout->setSpacing(8);
    keyRowLayout->addWidget(keyPath_, 1);
    keyRowLayout->addWidget(browseButton_);

    passphrase_ = new QLineEdit();
    passphrase_->setEchoMode(QLineEdit::Password);
    passphrase_->setPlaceholderText(QStringLiteral("私钥口令，无则留空"));

    auto *passwordRow = new QWidget();
    auto *passwordLayout = new QHBoxLayout(passwordRow);
    passwordLayout->setContentsMargins(0, 0, 0, 0);
    passwordLayout->setSpacing(8);
    passwordLayout->addWidget(password_, 1);
    passwordLayout->addWidget(clearPassword_);

    keyLabel_ = new QLabel(QStringLiteral("私钥文件"));
    passphraseLabel_ = new QLabel(QStringLiteral("私钥口令"));
    secretWarning_ = new QLabel(
        QStringLiteral("当前 Windows 账户无法解密已保存的口令，保存时会保留原密文。"));
    secretWarning_->setObjectName(QStringLiteral("muted"));
    secretWarning_->setWordWrap(true);
    secretWarning_->setVisible(false);

    authForm->addRow(QStringLiteral("认证方式"), authType_);
    authForm->addRow(QStringLiteral("登录口令"), passwordRow);
    authForm->addRow(keyLabel_, keyRow);
    authForm->addRow(passphraseLabel_, passphrase_);
    authForm->addRow(secretWarning_);
    layout->addWidget(auth);

    auto *extra = new QGroupBox(QStringLiteral("分组与备注"));
    auto *extraForm = new QFormLayout(extra);
    extraForm->setLabelAlignment(Qt::AlignRight | Qt::AlignVCenter);
    extraForm->setHorizontalSpacing(12);
    extraForm->setVerticalSpacing(8);
    group_ = new QLineEdit();
    group_->setPlaceholderText(QStringLiteral("例如：生产 / 测试"));
    tags_ = new QLineEdit();
    tags_->setPlaceholderText(QStringLiteral("用逗号分隔，例如：web, 数据库"));
    timeout_ = new QSpinBox();
    timeout_->setRange(0, 300);
    timeout_->setSuffix(QStringLiteral(" 秒"));
    timeout_->setSpecialValueText(QStringLiteral("使用全局配置"));
    timeout_->setFixedWidth(150);
    notes_ = new QPlainTextEdit();
    notes_->setFixedHeight(60);
    notes_->setPlaceholderText(QStringLiteral("备注信息（可选）"));
    extraForm->addRow(QStringLiteral("分组"), group_);
    extraForm->addRow(QStringLiteral("标签"), tags_);
    extraForm->addRow(QStringLiteral("连接超时"), timeout_);
    extraForm->addRow(QStringLiteral("备注"), notes_);
    layout->addWidget(extra);

    auto *footer = new QHBoxLayout();
    testButton_ = new QPushButton(QStringLiteral("测试连接"));
    footer->addWidget(testButton_);
    footer->addStretch(1);
    auto *buttons = new QDialogButtonBox();
    buttons->addButton(QStringLiteral("取消"), QDialogButtonBox::RejectRole);
    auto *saveButton = buttons->addButton(QStringLiteral("保存"), QDialogButtonBox::AcceptRole);
    saveButton->setObjectName(QStringLiteral("primary"));
    footer->addWidget(buttons);
    layout->addLayout(footer);

    connect(buttons, &QDialogButtonBox::rejected, this, &QDialog::reject);
    connect(buttons, &QDialogButtonBox::accepted, this, &HostDialog::save);
    connect(authType_, QOverload<int>::of(&QComboBox::currentIndexChanged), this,
            [this](int) { syncAuthFields(); });
    connect(browseButton_, &QPushButton::clicked, this, &HostDialog::browseKey);
    connect(testButton_, &QPushButton::clicked, this, &HostDialog::testConnection);
}

void HostDialog::fill(const std::optional<core::Host> &existing)
{
    if (!existing.has_value())
        return;
    const core::Host &host = existing.value();
    name_->setText(host.name);
    host_->setText(host.host);
    port_->setValue(host.port);
    username_->setText(host.username);
    const int index = authType_->findData(host.authType);
    authType_->setCurrentIndex(index < 0 ? 0 : index);
    keyPath_->setText(host.keyPath);
    group_->setText(host.group);
    tags_->setText(host.tags.join(QStringLiteral(", ")));
    timeout_->setValue(static_cast<int>(host.timeout));
    notes_->setPlainText(host.notes);
    if (!host.password.isEmpty()) {
        password_->setPlaceholderText(QStringLiteral("已保存，留空表示保持不变"));
        clearPassword_->setVisible(true);
    }
    if (!host.passphrase.isEmpty())
        passphrase_->setPlaceholderText(QStringLiteral("已保存，留空表示保持不变"));
    if (host.secretsUndecryptable) {
        secretWarning_->setVisible(true);
        password_->setPlaceholderText(QStringLiteral("无法解密，留空将保留原密文"));
    }
}

void HostDialog::syncAuthFields()
{
    const bool keyAuth = authType_->currentData().toString() == QString::fromLatin1(core::kAuthKey);
    keyLabel_->setVisible(keyAuth);
    keyPath_->setVisible(keyAuth);
    browseButton_->setVisible(keyAuth);
    passphraseLabel_->setVisible(keyAuth);
    passphrase_->setVisible(keyAuth);
}

void HostDialog::browseKey()
{
    const QString start = keyPath_->text().trimmed().isEmpty()
        ? QDir::homePath() + QStringLiteral("/.ssh")
        : keyPath_->text().trimmed();
    const QString path = QFileDialog::getOpenFileName(this, QStringLiteral("选择私钥文件"), start);
    if (!path.isEmpty())
        keyPath_->setText(path);
}

std::optional<core::Host> HostDialog::collect()
{
    core::Host host;
    host.id = existing_.has_value() ? existing_->id : core::newId();
    host.name = name_->text();
    host.host = host_->text();
    host.port = port_->value();
    host.username = username_->text();
    host.authType = authType_->currentData().toString();
    host.keyPath = keyPath_->text();
    host.group = group_->text();
    host.tags = core::cleanTags(tags_->text());
    host.notes = notes_->toPlainText();
    host.timeout = timeout_->value();
    host.createdAt = existing_.has_value() ? existing_->createdAt : core::isoNow();

    QString password = password_->text();
    QString passphrase = passphrase_->text();
    if (existing_.has_value()) {
        if (password.isEmpty() && !clearPassword_->isChecked()) {
            password = existing_->password;
            host.passwordToken = existing_->passwordToken;
        }
        if (passphrase.isEmpty()) {
            passphrase = existing_->passphrase;
            host.passphraseToken = existing_->passphraseToken;
        }
    }
    host.password = password;
    host.passphrase = passphrase;

    try {
        host.validate();
    } catch (const std::exception &error) {
        QMessageBox::warning(this, QStringLiteral("信息不完整"), QString::fromUtf8(error.what()));
        return std::nullopt;
    }
    return host;
}

void HostDialog::save()
{
    const std::optional<core::Host> candidate = collect();
    if (!candidate.has_value())
        return;
    result_ = candidate;
    accept();
}

void HostDialog::testConnection()
{
    const std::optional<core::Host> candidate = collect();
    if (!candidate.has_value())
        return;

    testButton_->setEnabled(false);
    testButton_->setText(QStringLiteral("测试中…"));
    const core::Host host = candidate.value();
    auto info = std::make_shared<QJsonObject>();
    runAsync(
        this, [this, host, info] { *info = service_->testConnectionHost(host, 0); },
        [this, info] {
            testButton_->setEnabled(true);
            testButton_->setText(QStringLiteral("测试连接"));
            QMessageBox::information(this, QStringLiteral("连接成功"),
                                     QStringLiteral("主机：%1\n服务器：%2\n主机密钥：%3")
                                         .arg(info->value(QStringLiteral("host")).toString(),
                                              info->value(QStringLiteral("server_version")).toString(),
                                              info->value(QStringLiteral("fingerprint")).toString()));
        },
        [this](const QString &message) {
            testButton_->setEnabled(true);
            testButton_->setText(QStringLiteral("测试连接"));
            QMessageBox::critical(this, QStringLiteral("连接失败"), message);
        });
}

} // namespace gui
