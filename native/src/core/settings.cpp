#include "core/settings.h"

#include "core/log.h"
#include "core/paths.h"

#include <QFile>
#include <QJsonDocument>
#include <QRandomGenerator>

#include <algorithm>

namespace core {

namespace {

int clampInt(int value, int low, int high, int fallback)
{
    if (value <= 0)
        value = fallback;
    return std::max(low, std::min(high, value));
}

} // namespace

Settings Settings::normalized() const
{
    Settings result;
    const bool policyKnown = writePolicy == QLatin1String("confirm")
        || writePolicy == QLatin1String("allow") || writePolicy == QLatin1String("deny");
    result.writePolicy = policyKnown ? writePolicy : QStringLiteral("confirm");
    result.confirmTimeout = clampInt(confirmTimeout, 5, 600, 60);
    result.connectTimeout = clampInt(connectTimeout, 3, 300, 15);
    result.mcpEnabled = mcpEnabled;
    result.mcpPort = clampInt(mcpPort, 1024, 65535, 39217);
    result.mcpToken = mcpToken.trimmed();
    return result;
}

QJsonObject Settings::toJson() const
{
    const Settings value = normalized();
    QJsonObject object;
    object.insert(QStringLiteral("write_policy"), value.writePolicy);
    object.insert(QStringLiteral("confirm_timeout"), value.confirmTimeout);
    object.insert(QStringLiteral("connect_timeout"), value.connectTimeout);
    object.insert(QStringLiteral("mcp_enabled"), value.mcpEnabled);
    object.insert(QStringLiteral("mcp_port"), value.mcpPort);
    object.insert(QStringLiteral("mcp_token"), value.mcpToken);
    return object;
}

Settings Settings::fromJson(const QJsonValue &value)
{
    if (!value.isObject())
        return Settings();
    const QJsonObject object = value.toObject();
    Settings settings;
    settings.writePolicy = object.value(QStringLiteral("write_policy")).toString(QStringLiteral("confirm"));
    settings.confirmTimeout = object.value(QStringLiteral("confirm_timeout")).toInt(60);
    settings.connectTimeout = object.value(QStringLiteral("connect_timeout")).toInt(15);
    settings.mcpEnabled = object.value(QStringLiteral("mcp_enabled")).toBool(false);
    settings.mcpPort = object.value(QStringLiteral("mcp_port")).toInt(39217);
    settings.mcpToken = object.value(QStringLiteral("mcp_token")).toString();
    return settings.normalized();
}

Settings Settings::load(const QString &path)
{
    const QString target = path.isEmpty() ? configFile() : path;
    QFile file(target);
    if (!file.exists())
        return Settings();
    if (!file.open(QIODevice::ReadOnly)) {
        logWarning(QStringLiteral("配置文件不可读，使用默认配置: %1").arg(target));
        return Settings();
    }
    QJsonParseError error{};
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &error);
    file.close();
    if (error.error != QJsonParseError::NoError) {
        logWarning(QStringLiteral("配置文件解析失败，使用默认配置: %1").arg(target));
        return Settings();
    }
    return fromJson(document.isObject() ? QJsonValue(document.object()) : QJsonValue());
}

void Settings::save(const QString &path) const
{
    const QString target = path.isEmpty() ? configFile() : path;
    const QByteArray payload = QJsonDocument(toJson()).toJson(QJsonDocument::Indented);
    atomicWrite(target, payload);
}

QString Settings::newToken()
{
    static const char *alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    QString token;
    token.reserve(32);
    for (int i = 0; i < 32; ++i)
        token.append(QLatin1Char(alphabet[QRandomGenerator::global()->bounded(64)]));
    return token;
}

Settings Settings::ensureToken()
{
    Settings settings = load().normalized();
    if (settings.mcpToken.isEmpty()) {
        settings.mcpToken = newToken();
        settings.save();
    }
    return settings;
}

QJsonObject opencodeConfigSnippet(const Settings &settings)
{
    const Settings value = settings.normalized();
    QJsonObject headers;
    headers.insert(QStringLiteral("Authorization"), QStringLiteral("Bearer ") + value.mcpToken);

    QJsonObject ssh;
    ssh.insert(QStringLiteral("type"), QStringLiteral("remote"));
    ssh.insert(QStringLiteral("url"), QStringLiteral("http://127.0.0.1:%1/mcp").arg(value.mcpPort));
    ssh.insert(QStringLiteral("headers"), headers);
    ssh.insert(QStringLiteral("oauth"), false);
    ssh.insert(QStringLiteral("enabled"), true);
    ssh.insert(QStringLiteral("timeout"), 120000);

    QJsonObject mcp;
    mcp.insert(QStringLiteral("ssh"), ssh);

    QJsonObject root;
    root.insert(QStringLiteral("$schema"), QStringLiteral("https://opencode.ai/config.json"));
    root.insert(QStringLiteral("mcp"), mcp);
    return root;
}

} // namespace core
