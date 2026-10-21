#pragma once

#include <QJsonObject>
#include <QJsonValue>
#include <QString>
#include <QStringList>

#include <stdexcept>

namespace core {

inline constexpr const char *kAuthPassword = "password";
inline constexpr const char *kAuthKey = "key";

struct Host {
    QString id;
    QString name;
    QString host;
    int port = 22;
    QString username;
    QString authType = QString::fromLatin1(kAuthPassword);
    QString password;
    QString keyPath;
    QString passphrase;
    QString group;
    QStringList tags;
    QString notes;
    double timeout = 0.0;
    QString createdAt;
    QString updatedAt;
    QString passwordToken;
    QString passphraseToken;
    bool secretsUndecryptable = false;

    void validate();
    QString display() const;
    QString endpoint() const;
    QJsonObject toPublic() const;
    QJsonObject toRecord() const;

    static Host fromRecord(const QJsonObject &record);
};

QStringList cleanTags(const QJsonValue &value);

} // namespace core
