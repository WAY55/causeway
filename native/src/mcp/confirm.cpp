#include "mcp/confirm.h"

#include "core/log.h"
#include "core/paths.h"

#include <QFile>
#include <QJsonDocument>
#include <QMutex>

#include <windows.h>

namespace mcp {

namespace {

QMutex g_confirmerMutex;
Confirmer g_confirmer;

QMutex g_runtimeMutex;

} // namespace

void setConfirmer(Confirmer confirmer)
{
    QMutexLocker locker(&g_confirmerMutex);
    g_confirmer = std::move(confirmer);
}

Decision requestConfirm(const QString &action, const QJsonObject &detail, int timeoutSeconds)
{
    Confirmer confirmer;
    {
        QMutexLocker locker(&g_confirmerMutex);
        confirmer = g_confirmer;
    }
    if (!confirmer) {
        Decision decision;
        decision.reason = QStringLiteral("桌面客户端未就绪，无法确认写操作");
        decision.origin = QStringLiteral("unavailable");
        return decision;
    }
    return confirmer(action, detail, timeoutSeconds);
}

Decision WriteGuard::check(const QString &action, const QJsonObject &detail)
{
    const core::Settings settings = core::Settings::load();
    if (settings.writePolicy == QLatin1String("allow")) {
        Decision decision;
        decision.allow = true;
        decision.reason = QStringLiteral("策略 allow：无需确认");
        decision.origin = QStringLiteral("policy");
        return decision;
    }
    if (settings.writePolicy == QLatin1String("deny")) {
        Decision decision;
        decision.reason = QStringLiteral("策略 deny：MCP 写操作已被禁止，可在桌面客户端“设置”中调整");
        decision.origin = QStringLiteral("policy");
        return decision;
    }
    Decision decision = requestConfirm(action, detail, settings.confirmTimeout);
    if (decision.allow && decision.reason.isEmpty())
        decision.reason = QStringLiteral("用户已确认");
    if (!decision.allow && decision.reason.isEmpty())
        decision.reason = QStringLiteral("用户拒绝该操作");
    return decision;
}

void writeRuntime(int port, const QString &token)
{
    QMutexLocker locker(&g_runtimeMutex);
    core::ensureAppDir();
    QJsonObject payload;
    payload.insert(QStringLiteral("port"), port);
    payload.insert(QStringLiteral("token"), token);
    payload.insert(QStringLiteral("pid"), static_cast<double>(GetCurrentProcessId()));
    try {
        core::atomicWrite(core::runtimeFile(), QJsonDocument(payload).toJson(QJsonDocument::Indented));
    } catch (const std::exception &error) {
        core::logWarning(QStringLiteral("写入 runtime.json 失败: %1").arg(QString::fromUtf8(error.what())));
    }
}

void clearRuntime(const QString &token)
{
    QMutexLocker locker(&g_runtimeMutex);
    const QString path = core::runtimeFile();
    if (!token.isEmpty()) {
        QFile file(path);
        if (file.open(QIODevice::ReadOnly)) {
            const QJsonObject payload = QJsonDocument::fromJson(file.readAll()).object();
            file.close();
            if (payload.value(QStringLiteral("token")).toString() != token)
                return;
        }
    }
    QFile::remove(path);
}

QJsonObject readRuntime()
{
    QMutexLocker locker(&g_runtimeMutex);
    QFile file(core::runtimeFile());
    if (!file.exists() || !file.open(QIODevice::ReadOnly))
        return QJsonObject();
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll());
    file.close();
    if (!document.isObject())
        return QJsonObject();
    const QJsonObject payload = document.object();
    if (payload.value(QStringLiteral("port")).toInt() <= 0
        || payload.value(QStringLiteral("token")).toString().isEmpty())
        return QJsonObject();
    return payload;
}

} // namespace mcp
