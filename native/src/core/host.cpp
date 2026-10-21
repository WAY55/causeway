#include "core/host.h"

#include "core/crypto.h"
#include "core/paths.h"
#include "core/log.h"

#include <QJsonArray>

#include <algorithm>

namespace core {

namespace {

QString decryptSecret(const QString &token, const QString &hostName)
{
    if (token.isEmpty())
        return QString();
    try {
        return unprotect(token);
    } catch (const CryptoError &error) {
        logWarning(QStringLiteral("主机 %1 的口令无法解密（可能来自其它 Windows 账户）: %2")
                       .arg(hostName, QString::fromUtf8(error.what())));
        return QString();
    }
}

} // namespace

QStringList cleanTags(const QJsonValue &value)
{
    QStringList items;
    if (value.isString()) {
        QString text = value.toString();
        text.replace(QStringLiteral("，"), QStringLiteral(","));
        items = text.split(QLatin1Char(','));
    } else if (value.isArray()) {
        const QJsonArray array = value.toArray();
        for (const QJsonValue &entry : array)
            items.append(entry.isString() ? entry.toString() : QJsonValue(entry).toVariant().toString());
    } else {
        return QStringList();
    }

    QStringList result;
    for (const QString &item : items) {
        const QString text = item.trimmed();
        if (!text.isEmpty() && !result.contains(text))
            result.append(text);
    }
    return result;
}

void Host::validate()
{
    name = name.trimmed();
    host = host.trimmed();
    username = username.trimmed();
    group = group.trimmed();
    keyPath = keyPath.trimmed();
    tags = cleanTags(QJsonArray::fromStringList(tags));

    if (name.isEmpty())
        name = host;
    if (host.isEmpty())
        throw std::runtime_error("主机地址不能为空");
    if (name.isEmpty())
        throw std::runtime_error("名称不能为空");
    if (username.isEmpty())
        throw std::runtime_error("用户名不能为空");
    if (port < 1 || port > 65535)
        throw std::runtime_error("端口必须在 1-65535 之间");
    if (authType != QLatin1String(kAuthPassword) && authType != QLatin1String(kAuthKey))
        throw std::runtime_error("认证方式必须是 password 或 key");
    if (authType == QLatin1String(kAuthKey) && keyPath.isEmpty())
        throw std::runtime_error("私钥认证需要填写私钥文件路径");
    if (timeout < 0)
        timeout = 0;
    if (createdAt.isEmpty())
        createdAt = isoNow();
    updatedAt = isoNow();
}

QString Host::display() const
{
    return name.isEmpty() ? host : name;
}

QString Host::endpoint() const
{
    return QStringLiteral("%1@%2:%3").arg(username, host).arg(port);
}

QJsonObject Host::toPublic() const
{
    QJsonObject object;
    object.insert(QStringLiteral("id"), id);
    object.insert(QStringLiteral("name"), display());
    object.insert(QStringLiteral("host"), host);
    object.insert(QStringLiteral("port"), port);
    object.insert(QStringLiteral("username"), username);
    object.insert(QStringLiteral("auth_type"), authType);
    object.insert(QStringLiteral("key_path"), keyPath);
    object.insert(QStringLiteral("has_password"), !password.isEmpty() || !passwordToken.isEmpty());
    object.insert(QStringLiteral("has_passphrase"), !passphrase.isEmpty() || !passphraseToken.isEmpty());
    object.insert(QStringLiteral("group"), group);
    object.insert(QStringLiteral("tags"), QJsonArray::fromStringList(tags));
    object.insert(QStringLiteral("notes"), notes);
    object.insert(QStringLiteral("created_at"), createdAt);
    object.insert(QStringLiteral("updated_at"), updatedAt);
    return object;
}

QJsonObject Host::toRecord() const
{
    QJsonObject object;
    object.insert(QStringLiteral("id"), id);
    object.insert(QStringLiteral("name"), name);
    object.insert(QStringLiteral("host"), host);
    object.insert(QStringLiteral("port"), port);
    object.insert(QStringLiteral("username"), username);
    object.insert(QStringLiteral("auth_type"), authType);
    object.insert(QStringLiteral("password"),
                  !password.isEmpty() ? protect(password) : passwordToken);
    object.insert(QStringLiteral("key_path"), keyPath);
    object.insert(QStringLiteral("passphrase"),
                  !passphrase.isEmpty() ? protect(passphrase) : passphraseToken);
    object.insert(QStringLiteral("group"), group);
    object.insert(QStringLiteral("tags"), QJsonArray::fromStringList(tags));
    object.insert(QStringLiteral("notes"), notes);
    object.insert(QStringLiteral("timeout"), timeout);
    object.insert(QStringLiteral("created_at"), createdAt);
    object.insert(QStringLiteral("updated_at"), updatedAt);
    return object;
}

Host Host::fromRecord(const QJsonObject &record)
{
    Host host;
    host.id = record.value(QStringLiteral("id")).toString();
    host.name = record.value(QStringLiteral("name")).toString();
    host.host = record.value(QStringLiteral("host")).toString();
    host.port = record.value(QStringLiteral("port")).toInt(22);
    if (host.port <= 0)
        host.port = 22;
    host.username = record.value(QStringLiteral("username")).toString();
    host.authType = record.value(QStringLiteral("auth_type")).toString(QString::fromLatin1(kAuthPassword));
    host.keyPath = record.value(QStringLiteral("key_path")).toString();
    host.group = record.value(QStringLiteral("group")).toString();
    host.tags = cleanTags(record.value(QStringLiteral("tags")));
    host.notes = record.value(QStringLiteral("notes")).toString();
    host.timeout = record.value(QStringLiteral("timeout")).toDouble(0.0);
    host.createdAt = record.value(QStringLiteral("created_at")).toString();
    host.updatedAt = record.value(QStringLiteral("updated_at")).toString();
    if (host.createdAt.isEmpty())
        host.createdAt = isoNow();
    if (host.updatedAt.isEmpty())
        host.updatedAt = host.createdAt;

    if (host.authType != QLatin1String(kAuthPassword) && host.authType != QLatin1String(kAuthKey)) {
        logWarning(QStringLiteral("主机 %1 认证方式非法，按口令认证处理").arg(host.name));
        host.authType = QString::fromLatin1(kAuthPassword);
    }
    if (host.id.isEmpty()) {
        host.id = newId();
        host.validate();
    }

    host.passwordToken = record.value(QStringLiteral("password")).toString();
    host.passphraseToken = record.value(QStringLiteral("passphrase")).toString();
    host.password = decryptSecret(host.passwordToken, host.name);
    host.passphrase = decryptSecret(host.passphraseToken, host.name);
    host.secretsUndecryptable = (!host.passwordToken.isEmpty() && host.password.isEmpty())
        || (!host.passphraseToken.isEmpty() && host.passphrase.isEmpty());
    return host;
}

} // namespace core
