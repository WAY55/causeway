#pragma once

#include <QJsonObject>
#include <QJsonValue>
#include <QString>

namespace core {

struct Settings {
    QString writePolicy = QStringLiteral("confirm");
    int confirmTimeout = 60;
    int connectTimeout = 15;
    bool mcpEnabled = false;
    int mcpPort = 39217;
    QString mcpToken;

    Settings normalized() const;
    QJsonObject toJson() const;

    static Settings fromJson(const QJsonValue &value);
    static Settings load(const QString &path = QString());
    void save(const QString &path = QString()) const;
    static QString newToken();
    static Settings ensureToken();
};

QJsonObject opencodeConfigSnippet(const Settings &settings);

} // namespace core
