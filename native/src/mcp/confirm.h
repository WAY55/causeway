#pragma once

#include "core/settings.h"

#include <QJsonObject>
#include <QString>

#include <functional>

namespace mcp {

struct Decision {
    bool allow = false;
    QString reason;
    QString origin = QStringLiteral("policy");
};

using Confirmer = std::function<Decision(const QString &action, const QJsonObject &detail, int timeoutSeconds)>;

void setConfirmer(Confirmer confirmer);
Decision requestConfirm(const QString &action, const QJsonObject &detail, int timeoutSeconds);

class WriteGuard {
public:
    Decision check(const QString &action, const QJsonObject &detail);
};

void writeRuntime(int port, const QString &token);
void clearRuntime(const QString &token = QString());
QJsonObject readRuntime();

} // namespace mcp
