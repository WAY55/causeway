#pragma once

#include "core/host.h"
#include "ssh/sshservice.h"

#include <QDialog>

#include <memory>
#include <optional>

class QCheckBox;
class QComboBox;
class QLabel;
class QLineEdit;
class QPlainTextEdit;
class QPushButton;
class QSpinBox;

namespace gui {

class HostDialog : public QDialog {
    Q_OBJECT
public:
    HostDialog(std::shared_ptr<ssh::SshService> service, const std::optional<core::Host> &existing,
               QWidget *parent = nullptr);

    std::optional<core::Host> host() const { return result_; }

private:
    void buildUi();
    void fill(const std::optional<core::Host> &existing);
    void syncAuthFields();
    void browseKey();
    void save();
    void testConnection();
    std::optional<core::Host> collect();

    std::shared_ptr<ssh::SshService> service_;
    std::optional<core::Host> existing_;
    std::optional<core::Host> result_;

    QLineEdit *name_ = nullptr;
    QLineEdit *host_ = nullptr;
    QSpinBox *port_ = nullptr;
    QLineEdit *username_ = nullptr;
    QComboBox *authType_ = nullptr;
    QLineEdit *password_ = nullptr;
    QCheckBox *clearPassword_ = nullptr;
    QLineEdit *keyPath_ = nullptr;
    QPushButton *browseButton_ = nullptr;
    QLineEdit *passphrase_ = nullptr;
    QLabel *keyLabel_ = nullptr;
    QLabel *passphraseLabel_ = nullptr;
    QLabel *secretWarning_ = nullptr;
    QLineEdit *group_ = nullptr;
    QLineEdit *tags_ = nullptr;
    QSpinBox *timeout_ = nullptr;
    QPlainTextEdit *notes_ = nullptr;
    QPushButton *testButton_ = nullptr;
};

} // namespace gui
