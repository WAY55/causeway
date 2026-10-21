#pragma once

#include <QDialog>
#include <QJsonObject>
#include <QString>

class QLabel;
class QPlainTextEdit;
class QPushButton;
class QTimer;

namespace gui {

class ConfirmDialog : public QDialog {
    Q_OBJECT
public:
    ConfirmDialog(const QString &action, const QJsonObject &detail, int timeoutSeconds,
                  QWidget *parent = nullptr);

    bool approved() const { return approved_; }

private:
    void buildDetailText(const QJsonObject &detail);
    void refreshCountdown();

    QLabel *actionLabel_ = nullptr;
    QPlainTextEdit *detailView_ = nullptr;
    QLabel *countdownLabel_ = nullptr;
    QPushButton *allowButton_ = nullptr;
    QPushButton *denyButton_ = nullptr;
    QTimer *timer_ = nullptr;
    int remaining_ = 0;
    bool approved_ = false;
};

} // namespace gui
