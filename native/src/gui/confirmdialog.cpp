#include "gui/confirmdialog.h"

#include "gui/theme.h"

#include <QHBoxLayout>
#include <QJsonArray>
#include <QJsonDocument>
#include <QLabel>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QTimer>
#include <QVBoxLayout>

namespace gui {

ConfirmDialog::ConfirmDialog(const QString &action, const QJsonObject &detail, int timeoutSeconds,
                             QWidget *parent)
    : QDialog(parent)
{
    setWindowTitle(QStringLiteral("MCP 写操作确认"));
    setModal(true);
    setMinimumWidth(520);
    setWindowFlag(Qt::WindowStaysOnTopHint, true);

    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(18, 16, 18, 14);
    layout->setSpacing(12);

    auto *title = new QLabel(QStringLiteral("AI 请求执行写操作，是否允许？"));
    title->setObjectName(QStringLiteral("title"));
    layout->addWidget(title);

    actionLabel_ = new QLabel(action);
    actionLabel_->setWordWrap(true);
    actionLabel_->setStyleSheet(QStringLiteral("color: %1; font-size: 13px; font-weight: 600;")
                                   .arg(QLatin1String(accentColor())));
    layout->addWidget(actionLabel_);

    detailView_ = new QPlainTextEdit();
    detailView_->setReadOnly(true);
    detailView_->setMinimumHeight(140);
    layout->addWidget(detailView_);
    buildDetailText(detail);

    countdownLabel_ = new QLabel();
    countdownLabel_->setObjectName(QStringLiteral("muted"));
    layout->addWidget(countdownLabel_);

    auto *buttons = new QHBoxLayout();
    buttons->addStretch(1);
    denyButton_ = new QPushButton(QStringLiteral("拒绝"));
    denyButton_->setObjectName(QStringLiteral("danger"));
    allowButton_ = new QPushButton(QStringLiteral("允许"));
    allowButton_->setObjectName(QStringLiteral("primary"));
    allowButton_->setDefault(true);
    buttons->addWidget(denyButton_);
    buttons->addWidget(allowButton_);
    layout->addLayout(buttons);

    connect(allowButton_, &QPushButton::clicked, this, [this] {
        approved_ = true;
        accept();
    });
    connect(denyButton_, &QPushButton::clicked, this, [this] {
        approved_ = false;
        reject();
    });

    remaining_ = timeoutSeconds > 0 ? timeoutSeconds : 60;
    refreshCountdown();
    timer_ = new QTimer(this);
    timer_->setInterval(1000);
    connect(timer_, &QTimer::timeout, this, [this] {
        --remaining_;
        if (remaining_ <= 0) {
            remaining_ = 0;
            refreshCountdown();
            approved_ = false;
            reject();
            return;
        }
        refreshCountdown();
    });
    timer_->start();
}

void ConfirmDialog::buildDetailText(const QJsonObject &detail)
{
    QStringList lines;
    for (auto it = detail.constBegin(); it != detail.constEnd(); ++it) {
        QString value;
        if (it.value().isString()) {
            value = it.value().toString();
        } else if (it.value().isBool()) {
            value = it.value().toBool() ? QStringLiteral("是") : QStringLiteral("否");
        } else if (it.value().isDouble()) {
            value = QString::number(it.value().toDouble());
        } else if (it.value().isArray()) {
            const QJsonArray array = it.value().toArray();
            QStringList items;
            for (const QJsonValue &item : array)
                items.append(item.toString());
            value = items.join(QStringLiteral("、"));
        } else {
            value = QString::fromUtf8(QJsonDocument(it.value().toObject()).toJson(QJsonDocument::Compact));
        }
        lines.append(QStringLiteral("%1：%2").arg(it.key(), value));
    }
    detailView_->setPlainText(lines.join(QLatin1Char('\n')));
}

void ConfirmDialog::refreshCountdown()
{
    countdownLabel_->setText(QStringLiteral("若 %1 秒内未操作，将自动拒绝。").arg(remaining_));
}

} // namespace gui
