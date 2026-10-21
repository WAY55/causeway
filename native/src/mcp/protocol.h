#pragma once

#include "mcp/tools.h"

#include <QJsonObject>
#include <QString>

#include <memory>
#include <optional>

namespace mcp {

class McpProtocol {
public:
    explicit McpProtocol(std::shared_ptr<ToolBox> toolbox);

    std::optional<QJsonObject> handle(const QJsonObject &message);

    static QString latestProtocolVersion();

private:
    QJsonObject callTool(const QString &name, const QJsonValue &arguments);

    std::shared_ptr<ToolBox> toolbox_;
    QString name_;
    QString version_;
};

} // namespace mcp
