#pragma once

#include "core/store.h"
#include "mcp/confirm.h"
#include "ssh/sshservice.h"

#include <QJsonArray>
#include <QJsonObject>
#include <QString>

#include <memory>
#include <stdexcept>

namespace mcp {

class ToolError : public std::runtime_error {
public:
    explicit ToolError(const QString &message)
        : std::runtime_error(message.toStdString())
    {
    }
};

class ToolBox {
public:
    ToolBox(std::shared_ptr<core::HostStore> store, std::shared_ptr<ssh::SshService> service);

    static QJsonArray specs();
    QJsonObject call(const QString &name, const QJsonObject &arguments);

private:
    QJsonObject dispatch(const QString &name, const QJsonObject &arguments);
    void confirmWrite(const QString &action, const QJsonObject &detail);
    static QString requireString(const QJsonObject &arguments, const QString &key);
    core::Host requireHost(const QJsonObject &arguments);
    core::Host findHost(const QString &hostId) const;

    std::shared_ptr<core::HostStore> store_;
    std::shared_ptr<ssh::SshService> service_;
    WriteGuard guard_;
};

} // namespace mcp
