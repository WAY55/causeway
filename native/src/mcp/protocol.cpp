#include "mcp/protocol.h"

#include "core/log.h"
#include "core/paths.h"

#include <QJsonArray>
#include <QJsonDocument>

namespace mcp {

namespace {

const char *kLatestProtocolVersion = "2025-06-18";
const QStringList kSupportedProtocolVersions = {QStringLiteral("2024-11-05"),
                                                QStringLiteral("2025-03-26"),
                                                QStringLiteral("2025-06-18")};

const char *kInstructions =
    "此服务管理本机保存的 SSH 主机。先用 ssh_list_hosts 获取 host_id；"
    "读写远端文件用 ssh_sftp_*；命令执行为写操作，需要用户在桌面客户端确认。";

QJsonObject okResult(const QJsonValue &id, const QJsonObject &result)
{
    QJsonObject response;
    response.insert(QStringLiteral("jsonrpc"), QStringLiteral("2.0"));
    response.insert(QStringLiteral("id"), id);
    response.insert(QStringLiteral("result"), result);
    return response;
}

QJsonObject errorResult(const QJsonValue &id, int code, const QString &message)
{
    QJsonObject error;
    error.insert(QStringLiteral("code"), code);
    error.insert(QStringLiteral("message"), message);

    QJsonObject response;
    response.insert(QStringLiteral("jsonrpc"), QStringLiteral("2.0"));
    response.insert(QStringLiteral("id"), id);
    response.insert(QStringLiteral("error"), error);
    return response;
}

QJsonObject textResult(const QString &text, bool isError)
{
    QJsonObject content;
    content.insert(QStringLiteral("type"), QStringLiteral("text"));
    content.insert(QStringLiteral("text"), text);

    QJsonArray array;
    array.append(content);

    QJsonObject result;
    result.insert(QStringLiteral("content"), array);
    result.insert(QStringLiteral("isError"), isError);
    return result;
}

} // namespace

McpProtocol::McpProtocol(std::shared_ptr<ToolBox> toolbox)
      : toolbox_(std::move(toolbox)), name_(QStringLiteral("causeway")), version_(QStringLiteral("1.0.0"))
{
}

QString McpProtocol::latestProtocolVersion()
{
    return QString::fromLatin1(kLatestProtocolVersion);
}

std::optional<QJsonObject> McpProtocol::handle(const QJsonObject &message)
{
    if (!message.contains(QStringLiteral("id")))
        return std::nullopt;

    const QJsonValue requestId = message.value(QStringLiteral("id"));
    const QJsonValue methodValue = message.value(QStringLiteral("method"));
    if (!methodValue.isString())
        return errorResult(requestId, -32600, QStringLiteral("无效请求"));

    const QString method = methodValue.toString();
    const QJsonObject params = message.value(QStringLiteral("params")).toObject();

    if (method == QLatin1String("initialize")) {
        const QString requested = params.value(QStringLiteral("protocolVersion")).toString();
        const QString version = kSupportedProtocolVersions.contains(requested)
            ? requested
            : QString::fromLatin1(kLatestProtocolVersion);

        QJsonObject toolsCapability;
        toolsCapability.insert(QStringLiteral("listChanged"), false);
        QJsonObject capabilities;
        capabilities.insert(QStringLiteral("tools"), toolsCapability);

        QJsonObject serverInfo;
        serverInfo.insert(QStringLiteral("name"), name_);
        serverInfo.insert(QStringLiteral("version"), version_);

        QJsonObject result;
        result.insert(QStringLiteral("protocolVersion"), version);
        result.insert(QStringLiteral("capabilities"), capabilities);
        result.insert(QStringLiteral("serverInfo"), serverInfo);
        result.insert(QStringLiteral("instructions"), QString::fromUtf8(kInstructions));
        return okResult(requestId, result);
    }

    if (method.startsWith(QLatin1String("notifications/")))
        return std::nullopt;

    if (method == QLatin1String("ping"))
        return okResult(requestId, QJsonObject());

    if (method == QLatin1String("tools/list")) {
        QJsonObject result;
        result.insert(QStringLiteral("tools"), ToolBox::specs());
        return okResult(requestId, result);
    }

    if (method == QLatin1String("tools/call")) {
        if (!message.value(QStringLiteral("params")).isObject())
            return errorResult(requestId, -32602, QStringLiteral("params 必须是对象"));
        const QString toolName = params.value(QStringLiteral("name")).toString();
        if (toolName.isEmpty())
            return errorResult(requestId, -32602, QStringLiteral("tools/call 缺少 name"));
        return okResult(requestId, callTool(toolName, params.value(QStringLiteral("arguments"))));
    }

    return errorResult(requestId, -32601, QStringLiteral("未实现的方法: %1").arg(method));
}

QJsonObject McpProtocol::callTool(const QString &name, const QJsonValue &arguments)
{
    try {
        const QJsonObject params = arguments.isObject() ? arguments.toObject() : QJsonObject();
        if (!arguments.isUndefined() && !arguments.isNull() && !arguments.isObject())
            return textResult(QStringLiteral("arguments 必须是对象"), true);
        const QJsonObject result = toolbox_->call(name, params);
        return textResult(QString::fromUtf8(QJsonDocument(result).toJson(QJsonDocument::Indented)), false);
    } catch (const ToolError &error) {
        core::logWarning(QStringLiteral("工具 %1 失败: %2").arg(name, QString::fromUtf8(error.what())));
        return textResult(QString::fromUtf8(error.what()), true);
    } catch (const std::exception &error) {
        core::logError(QStringLiteral("工具 %1 异常: %2").arg(name, QString::fromUtf8(error.what())));
        return textResult(QStringLiteral("内部错误: %1").arg(QString::fromUtf8(error.what())), true);
    }
}

} // namespace mcp
