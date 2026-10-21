#include "mcp/tools.h"

#include "core/log.h"
#include "core/paths.h"
#include "core/settings.h"

#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QStringList>

#include <algorithm>

namespace mcp {

namespace {

const char *kVersion = "0.1.0";

QJsonObject stringProperty(const QString &description)
{
    QJsonObject property;
    property.insert(QStringLiteral("type"), QStringLiteral("string"));
    property.insert(QStringLiteral("description"), description);
    return property;
}

QJsonObject integerProperty(const QString &description)
{
    QJsonObject property;
    property.insert(QStringLiteral("type"), QStringLiteral("integer"));
    property.insert(QStringLiteral("description"), description);
    return property;
}

QJsonObject integerProperty(const QString &description, int minimum, int maximum)
{
    QJsonObject property = integerProperty(description);
    property.insert(QStringLiteral("minimum"), minimum);
    property.insert(QStringLiteral("maximum"), maximum);
    return property;
}

QJsonObject booleanProperty(const QString &description, bool defaultValue)
{
    QJsonObject property;
    property.insert(QStringLiteral("type"), QStringLiteral("boolean"));
    property.insert(QStringLiteral("description"), description);
    property.insert(QStringLiteral("default"), defaultValue);
    return property;
}

QJsonObject objectSchema(const QJsonObject &properties, const QStringList &required = QStringList())
{
    QJsonObject schema;
    schema.insert(QStringLiteral("type"), QStringLiteral("object"));
    schema.insert(QStringLiteral("properties"), properties);
    schema.insert(QStringLiteral("additionalProperties"), false);
    if (!required.isEmpty()) {
        QJsonArray requiredArray;
        for (const QString &name : required)
            requiredArray.append(name);
        schema.insert(QStringLiteral("required"), requiredArray);
    }
    return schema;
}

QJsonObject toolSpec(const QString &name, const QString &description, const QJsonObject &schema,
                     bool write, int readOnlyHint = -1)
{
    QJsonObject annotations;
    annotations.insert(QStringLiteral("readOnlyHint"),
                       readOnlyHint < 0 ? !write : (readOnlyHint != 0));
    annotations.insert(QStringLiteral("destructiveHint"), write);

    QJsonObject spec;
    spec.insert(QStringLiteral("name"), name);
    spec.insert(QStringLiteral("description"), description);
    spec.insert(QStringLiteral("inputSchema"), schema);
    spec.insert(QStringLiteral("annotations"), annotations);
    return spec;
}

QJsonObject hostDetail(const core::Host &host)
{
    QJsonObject detail;
    detail.insert(QStringLiteral("主机"), host.endpoint());
    return detail;
}

QStringList splitTags(const QStringList &tags)
{
    return tags;
}

} // namespace

QJsonArray ToolBox::specs()
{
    static const QJsonObject hostIdProperty = stringProperty(QStringLiteral("主机 ID，来自 ssh_list_hosts 返回的 id"));
    static const QJsonObject sessionIdProperty =
        stringProperty(QStringLiteral("已建立会话的 session_id（与 host_id 二选一）"));
    static const QJsonObject tagsProperty = stringProperty(QStringLiteral("标签，字符串数组或逗号分隔字符串"));

    QJsonArray specs;
    specs.append(toolSpec(
        QStringLiteral("ssh_list_hosts"),
        QStringLiteral("列出桌面客户端中保存的 SSH 主机（不含口令）。可用 query 按名称/地址/用户/分组/标签过滤。"),
        objectSchema({{QStringLiteral("query"), stringProperty(QStringLiteral("可选过滤关键字"))}}), false));
    specs.append(toolSpec(QStringLiteral("ssh_get_host"),
                          QStringLiteral("按 host_id 获取单个主机详情，并附带该主机当前的会话信息。"),
                          objectSchema({{QStringLiteral("host_id"), hostIdProperty}},
                                       {QStringLiteral("host_id")}),
                          false));
    specs.append(toolSpec(
        QStringLiteral("ssh_test_connection"),
        QStringLiteral("测试到某台主机的 SSH 连接（含认证），返回服务器版本与主机密钥指纹，不会留下会话。"
                       "注意：首次连接会把主机密钥写入 known_hosts。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("timeout"), integerProperty(QStringLiteral("连接超时秒数"), 3, 120)}},
                     {QStringLiteral("host_id")}),
        false, 0));
    specs.append(toolSpec(QStringLiteral("ssh_list_sessions"),
                          QStringLiteral("列出当前进程内保持的 SSH 会话（含空闲秒数）。"), objectSchema({}),
                          false));
    specs.append(toolSpec(
        QStringLiteral("ssh_sftp_list"),
        QStringLiteral("列出远端目录内容（名称、大小、修改时间、权限、是否目录）。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("path"), stringProperty(QStringLiteral("远端目录，默认 ."))}},
                     {QStringLiteral("host_id")}),
        false));
    specs.append(toolSpec(
        QStringLiteral("ssh_sftp_read"),
        QStringLiteral("读取远端文本文件内容（UTF-8，默认最多 64KB，超出标记 truncated）。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("path"), stringProperty(QStringLiteral("远端文件路径"))},
                      {QStringLiteral("max_bytes"),
                       integerProperty(QStringLiteral("最大读取字节数"), 1, 2000000)}},
                     {QStringLiteral("host_id"), QStringLiteral("path")}),
        false));
    specs.append(toolSpec(QStringLiteral("ssh_tunnel_list"), QStringLiteral("列出当前运行的本地端口转发。"),
                          objectSchema({}), false));
    specs.append(toolSpec(QStringLiteral("ssh_get_settings"),
                          QStringLiteral("读取 MCP 写策略、超时配置、数据目录，以及桌面客户端确认服务是否在线。"),
                          objectSchema({}), false));
    specs.append(toolSpec(
        QStringLiteral("ssh_add_host"),
        QStringLiteral("新增一台 SSH 主机配置。需要用户在桌面客户端确认后才会写入。"),
        objectSchema(
            {{QStringLiteral("name"), stringProperty(QStringLiteral("显示名称，缺省用 host"))},
             {QStringLiteral("host"), stringProperty(QStringLiteral("主机地址或 IP"))},
             {QStringLiteral("port"), integerProperty(QStringLiteral("SSH 端口，默认 22"), 1, 65535)},
             {QStringLiteral("username"), stringProperty(QStringLiteral("登录用户名"))},
             {QStringLiteral("auth_type"),
              stringProperty(QStringLiteral("认证方式：password 或 key，默认 password"))},
             {QStringLiteral("password"),
              stringProperty(QStringLiteral("登录口令（若为 key 认证，可用于二次口令）"))},
             {QStringLiteral("key_path"),
              stringProperty(QStringLiteral("私钥文件路径（auth_type=key 时必填）"))},
             {QStringLiteral("passphrase"), stringProperty(QStringLiteral("私钥口令"))},
             {QStringLiteral("group"), stringProperty(QStringLiteral("分组名"))},
             {QStringLiteral("tags"), tagsProperty},
             {QStringLiteral("notes"), stringProperty(QStringLiteral("备注"))},
             {QStringLiteral("timeout"),
              integerProperty(QStringLiteral("连接超时秒数，0 表示使用全局配置"), 0, 300)}},
            {QStringLiteral("host"), QStringLiteral("username")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_update_host"),
        QStringLiteral("更新已有主机配置（仅更新传入的字段）。需要用户在桌面客户端确认。传空字符串可清除口令。"),
        objectSchema(
            {{QStringLiteral("host_id"), hostIdProperty},
             {QStringLiteral("name"), stringProperty(QStringLiteral("显示名称"))},
             {QStringLiteral("host"), stringProperty(QStringLiteral("主机地址或 IP"))},
             {QStringLiteral("port"), integerProperty(QStringLiteral("SSH 端口"), 1, 65535)},
             {QStringLiteral("username"), stringProperty(QStringLiteral("登录用户名"))},
             {QStringLiteral("auth_type"), stringProperty(QStringLiteral("认证方式：password 或 key"))},
             {QStringLiteral("password"),
              stringProperty(QStringLiteral("登录口令，空字符串表示清除"))},
             {QStringLiteral("key_path"), stringProperty(QStringLiteral("私钥文件路径"))},
             {QStringLiteral("passphrase"),
              stringProperty(QStringLiteral("私钥口令，空字符串表示清除"))},
             {QStringLiteral("group"), stringProperty(QStringLiteral("分组名"))},
             {QStringLiteral("tags"), tagsProperty},
             {QStringLiteral("notes"), stringProperty(QStringLiteral("备注"))},
             {QStringLiteral("timeout"),
              integerProperty(QStringLiteral("连接超时秒数，0 表示使用全局配置"), 0, 300)}},
            {QStringLiteral("host_id")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_delete_host"),
        QStringLiteral("删除主机配置，并断开其会话、停止其端口转发。需要用户在桌面客户端确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty}}, {QStringLiteral("host_id")}), true));
    specs.append(toolSpec(
        QStringLiteral("ssh_connect"),
        QStringLiteral("建立（或复用）到主机的 SSH 会话，返回 session_id，后续命令可复用该会话。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty}}, {QStringLiteral("host_id")}), true));
    specs.append(toolSpec(
        QStringLiteral("ssh_disconnect"), QStringLiteral("关闭指定 SSH 会话。需要用户确认。"),
        objectSchema({{QStringLiteral("session_id"), stringProperty(QStringLiteral("会话 ID"))}},
                     {QStringLiteral("session_id")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_exec"),
        QStringLiteral("在远端执行一条非交互命令，返回 exit_code/stdout/stderr。可直接传 host_id（自动建会话）。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("session_id"), sessionIdProperty},
                      {QStringLiteral("command"), stringProperty(QStringLiteral("要执行的远端命令"))},
                      {QStringLiteral("timeout"),
                       integerProperty(QStringLiteral("执行超时秒数，默认 60"), 1, 600)}},
                     {QStringLiteral("command")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_sftp_upload"), QStringLiteral("把本地文件上传到远端路径。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("local_path"), stringProperty(QStringLiteral("本地文件绝对路径"))},
                      {QStringLiteral("remote_path"), stringProperty(QStringLiteral("远端目标路径"))}},
                     {QStringLiteral("host_id"), QStringLiteral("local_path"),
                      QStringLiteral("remote_path")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_sftp_download"),
        QStringLiteral("把远端文件下载到本地路径（自动创建本地父目录）。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("remote_path"), stringProperty(QStringLiteral("远端文件路径"))},
                      {QStringLiteral("local_path"), stringProperty(QStringLiteral("本地目标路径"))}},
                     {QStringLiteral("host_id"), QStringLiteral("remote_path"),
                      QStringLiteral("local_path")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_sftp_write"),
        QStringLiteral("写入远端文本文件（UTF-8），默认覆盖，append=true 时追加。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("path"), stringProperty(QStringLiteral("远端文件路径"))},
                      {QStringLiteral("content"), stringProperty(QStringLiteral("文件内容"))},
                      {QStringLiteral("append"), booleanProperty(QStringLiteral("是否追加写入"), false)}},
                     {QStringLiteral("host_id"), QStringLiteral("path"), QStringLiteral("content")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_sftp_mkdir"), QStringLiteral("在远端创建目录。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("path"), stringProperty(QStringLiteral("目录路径"))}},
                     {QStringLiteral("host_id"), QStringLiteral("path")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_sftp_delete"),
        QStringLiteral("删除远端文件或目录（目录需 recursive=true）。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("path"), stringProperty(QStringLiteral("远端路径"))},
                      {QStringLiteral("recursive"), booleanProperty(QStringLiteral("递归删除目录"), false)}},
                     {QStringLiteral("host_id"), QStringLiteral("path")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_tunnel_start"),
        QStringLiteral("建立本地端口转发（127.0.0.1:local_port -> remote_host:remote_port），local_port 传 0 可自动分配。需要用户确认。"),
        objectSchema({{QStringLiteral("host_id"), hostIdProperty},
                      {QStringLiteral("local_port"),
                       integerProperty(QStringLiteral("本地监听端口，0 表示自动分配"), 0, 65535)},
                      {QStringLiteral("remote_host"),
                       stringProperty(QStringLiteral("目标主机（从 SSH 服务器视角）"))},
                      {QStringLiteral("remote_port"), integerProperty(QStringLiteral("目标端口"), 1, 65535)}},
                     {QStringLiteral("host_id"), QStringLiteral("remote_host"),
                      QStringLiteral("remote_port")}),
        true));
    specs.append(toolSpec(
        QStringLiteral("ssh_tunnel_stop"), QStringLiteral("停止指定端口转发。需要用户确认。"),
        objectSchema({{QStringLiteral("tunnel_id"),
                       stringProperty(QStringLiteral("隧道 ID，来自 ssh_tunnel_list"))}},
                     {QStringLiteral("tunnel_id")}),
        true));
    return specs;
}

ToolBox::ToolBox(std::shared_ptr<core::HostStore> store, std::shared_ptr<ssh::SshService> service)
    : store_(std::move(store)), service_(std::move(service))
{
}

QString ToolBox::requireString(const QJsonObject &arguments, const QString &key)
{
    const QJsonValue value = arguments.value(key);
    if (value.isUndefined() || value.isNull())
        throw ToolError(QStringLiteral("缺少参数: %1").arg(key));
    const QString text = value.isString() ? value.toString() : value.toVariant().toString();
    if (text.trimmed().isEmpty())
        throw ToolError(QStringLiteral("缺少参数: %1").arg(key));
    return text.trimmed();
}

core::Host ToolBox::findHost(const QString &hostId) const
{
    const QVector<core::Host> hosts = store_->listHosts();
    for (const core::Host &host : hosts) {
        if (host.id == hostId)
            return host;
    }
    throw std::runtime_error(QStringLiteral("主机不存在: %1").arg(hostId).toStdString());
}

core::Host ToolBox::requireHost(const QJsonObject &arguments)
{
    return findHost(requireString(arguments, QStringLiteral("host_id")));
}

void ToolBox::confirmWrite(const QString &action, const QJsonObject &detail)
{
    const Decision decision = guard_.check(action, detail);
    if (!decision.allow)
        throw ToolError(QStringLiteral("写操作未获批准：%1").arg(decision.reason));
}

QJsonObject ToolBox::call(const QString &name, const QJsonObject &arguments)
{
    try {
        service_->cleanupIdle();
        return dispatch(name, arguments);
    } catch (const ToolError &) {
        throw;
    } catch (const std::exception &error) {
        throw ToolError(QString::fromUtf8(error.what()).trimmed());
    }
}

QJsonObject ToolBox::dispatch(const QString &name, const QJsonObject &args)
{
    if (name == QLatin1String("ssh_list_hosts")) {
        const QVector<core::Host> hosts = store_->find(args.value(QStringLiteral("query")).toString());
        QJsonArray array;
        for (const core::Host &host : hosts)
            array.append(host.toPublic());
        QJsonObject result;
        result.insert(QStringLiteral("count"), array.size());
        result.insert(QStringLiteral("hosts"), array);
        return result;
    }

    if (name == QLatin1String("ssh_get_host")) {
        const core::Host host = requireHost(args);
        QJsonArray sessions;
        const QJsonArray all = service_->listSessions();
        for (const QJsonValue &value : all) {
            const QJsonObject session = value.toObject();
            if (session.value(QStringLiteral("host_id")).toString() == host.id)
                sessions.append(session);
        }
        QJsonObject result;
        result.insert(QStringLiteral("host"), host.toPublic());
        result.insert(QStringLiteral("sessions"), sessions);
        return result;
    }

    if (name == QLatin1String("ssh_test_connection")) {
        const core::Host host = requireHost(args);
        const double timeout = args.value(QStringLiteral("timeout")).toDouble(0);
        return service_->testConnection(host.id, timeout);
    }

    if (name == QLatin1String("ssh_list_sessions")) {
        const QJsonArray sessions = service_->listSessions();
        QJsonObject result;
        result.insert(QStringLiteral("count"), sessions.size());
        result.insert(QStringLiteral("sessions"), sessions);
        return result;
    }

    if (name == QLatin1String("ssh_sftp_list")) {
        const core::Host host = requireHost(args);
        return service_->sftpList(host.id, args.value(QStringLiteral("path")).toString(QStringLiteral(".")));
    }

    if (name == QLatin1String("ssh_sftp_read")) {
        const core::Host host = requireHost(args);
        const QString path = requireString(args, QStringLiteral("path"));
        const int maxBytes = args.value(QStringLiteral("max_bytes")).toInt(65536);
        return service_->sftpRead(host.id, path, maxBytes);
    }

    if (name == QLatin1String("ssh_tunnel_list")) {
        const QJsonArray tunnels = service_->listTunnels();
        QJsonObject result;
        result.insert(QStringLiteral("count"), tunnels.size());
        result.insert(QStringLiteral("tunnels"), tunnels);
        return result;
    }

    if (name == QLatin1String("ssh_get_settings")) {
        const core::Settings settings = core::Settings::load();
        QJsonObject result;
        result.insert(QStringLiteral("version"), QString::fromLatin1(kVersion));
        result.insert(QStringLiteral("data_dir"), core::appDir());
        result.insert(QStringLiteral("hosts_file"), core::hostsFile());
        result.insert(QStringLiteral("write_policy"), settings.writePolicy);
        result.insert(QStringLiteral("confirm_timeout"), settings.confirmTimeout);
        result.insert(QStringLiteral("connect_timeout"), settings.connectTimeout);
        result.insert(QStringLiteral("gui_confirm_service"), mcp::readRuntime().contains(QStringLiteral("port")));
        return result;
    }

    if (name == QLatin1String("ssh_add_host")) {
        core::Host host;
        host.name = args.value(QStringLiteral("name")).toString(args.value(QStringLiteral("host")).toString());
        host.host = args.value(QStringLiteral("host")).toString();
        host.username = args.value(QStringLiteral("username")).toString();
        host.port = args.value(QStringLiteral("port")).toInt(22);
        host.authType = args.value(QStringLiteral("auth_type")).toString(QString::fromLatin1(core::kAuthPassword));
        host.password = args.value(QStringLiteral("password")).toString();
        host.keyPath = args.value(QStringLiteral("key_path")).toString();
        host.passphrase = args.value(QStringLiteral("passphrase")).toString();
        host.group = args.value(QStringLiteral("group")).toString();
        host.tags = core::cleanTags(args.value(QStringLiteral("tags")));
        host.notes = args.value(QStringLiteral("notes")).toString();
        host.timeout = args.value(QStringLiteral("timeout")).toDouble(0);
        host.id = core::newId();
        host.createdAt = core::isoNow();
        host.validate();

        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("认证方式"), host.authType);
        detail.insert(QStringLiteral("私钥"), host.keyPath.isEmpty() ? QStringLiteral("-") : host.keyPath);
        detail.insert(QStringLiteral("分组"), host.group.isEmpty() ? QStringLiteral("-") : host.group);
        confirmWrite(QStringLiteral("新增 SSH 主机「%1」").arg(host.display()), detail);

        store_->add(host);
        QJsonObject result;
        result.insert(QStringLiteral("ok"), true);
        result.insert(QStringLiteral("host"), host.toPublic());
        return result;
    }

    if (name == QLatin1String("ssh_update_host")) {
        const core::Host existing = requireHost(args);
        core::Host updated = existing;
        QStringList touched;

        const QStringList stringKeys = {QStringLiteral("name"), QStringLiteral("host"),
                                        QStringLiteral("username"), QStringLiteral("auth_type"),
                                        QStringLiteral("key_path"), QStringLiteral("group"),
                                        QStringLiteral("notes")};
        for (const QString &key : stringKeys) {
            const QJsonValue value = args.value(key);
            if (value.isUndefined() || value.isNull())
                continue;
            const QString text = value.toString();
            if (key == QLatin1String("name"))
                updated.name = text;
            else if (key == QLatin1String("host"))
                updated.host = text;
            else if (key == QLatin1String("username"))
                updated.username = text;
            else if (key == QLatin1String("auth_type"))
                updated.authType = text;
            else if (key == QLatin1String("key_path"))
                updated.keyPath = text;
            else if (key == QLatin1String("group"))
                updated.group = text;
            else
                updated.notes = text;
            touched.append(key);
        }

        if (args.contains(QStringLiteral("password")) && !args.value(QStringLiteral("password")).isNull()) {
            updated.password = args.value(QStringLiteral("password")).toString();
            if (updated.password.isEmpty())
                updated.passwordToken.clear();
            touched.append(QStringLiteral("password"));
        }
        if (args.contains(QStringLiteral("passphrase")) && !args.value(QStringLiteral("passphrase")).isNull()) {
            updated.passphrase = args.value(QStringLiteral("passphrase")).toString();
            if (updated.passphrase.isEmpty())
                updated.passphraseToken.clear();
            touched.append(QStringLiteral("passphrase"));
        }
        if (args.contains(QStringLiteral("port")) && !args.value(QStringLiteral("port")).isNull()) {
            updated.port = args.value(QStringLiteral("port")).toInt(updated.port);
            touched.append(QStringLiteral("port"));
        }
        if (args.contains(QStringLiteral("timeout")) && !args.value(QStringLiteral("timeout")).isNull()) {
            updated.timeout = args.value(QStringLiteral("timeout")).toDouble(0);
            touched.append(QStringLiteral("timeout"));
        }
        if (args.contains(QStringLiteral("tags"))) {
            updated.tags = core::cleanTags(args.value(QStringLiteral("tags")));
            touched.append(QStringLiteral("tags"));
        }
        if (touched.isEmpty())
            throw ToolError(QStringLiteral("没有需要更新的字段"));

        updated.validate();

        QStringList diff;
        auto addDiff = [&diff](const QString &label, const QString &before, const QString &after) {
            if (before != after)
                diff.append(QStringLiteral("%1：%2 → %3").arg(label, before, after));
        };
        if (touched.contains(QStringLiteral("name")))
            addDiff(QStringLiteral("名称"), existing.display(), updated.display());
        if (touched.contains(QStringLiteral("host")))
            addDiff(QStringLiteral("主机"), existing.host, updated.host);
        if (touched.contains(QStringLiteral("port")))
            addDiff(QStringLiteral("端口"), QString::number(existing.port), QString::number(updated.port));
        if (touched.contains(QStringLiteral("username")))
            addDiff(QStringLiteral("用户名"), existing.username, updated.username);
        if (touched.contains(QStringLiteral("auth_type")))
            addDiff(QStringLiteral("认证方式"), existing.authType, updated.authType);
        if (touched.contains(QStringLiteral("key_path")))
            addDiff(QStringLiteral("私钥文件"), existing.keyPath, updated.keyPath);
        if (touched.contains(QStringLiteral("password")))
            diff.append(QStringLiteral("登录口令：%1")
                            .arg(updated.password.isEmpty() ? QStringLiteral("已清除")
                                                            : QStringLiteral("已设置")));
        if (touched.contains(QStringLiteral("passphrase")))
            diff.append(QStringLiteral("私钥口令：%1")
                            .arg(updated.passphrase.isEmpty() ? QStringLiteral("已清除")
                                                              : QStringLiteral("已设置")));
        if (touched.contains(QStringLiteral("group")))
            addDiff(QStringLiteral("分组"), existing.group, updated.group);
        if (touched.contains(QStringLiteral("tags")))
            addDiff(QStringLiteral("标签"), splitTags(existing.tags).join(QStringLiteral("、")),
                    splitTags(updated.tags).join(QStringLiteral("、")));
        if (touched.contains(QStringLiteral("notes")))
            addDiff(QStringLiteral("备注"), existing.notes, updated.notes);
        if (touched.contains(QStringLiteral("timeout")))
            addDiff(QStringLiteral("连接超时"), QString::number(existing.timeout),
                    QString::number(updated.timeout));

        QJsonObject detail = hostDetail(updated);
        detail.insert(QStringLiteral("变更"),
                      diff.isEmpty() ? QStringLiteral("（字段已更新）") : diff.join(QLatin1Char('\n')));
        confirmWrite(QStringLiteral("修改 SSH 主机「%1」").arg(updated.display()), detail);

        store_->update(updated);
        QJsonObject result;
        result.insert(QStringLiteral("ok"), true);
        result.insert(QStringLiteral("host"), updated.toPublic());
        return result;
    }

    if (name == QLatin1String("ssh_delete_host")) {
        const core::Host host = requireHost(args);
        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("影响"), QStringLiteral("同时断开其会话与端口转发"));
        confirmWrite(QStringLiteral("删除 SSH 主机「%1」").arg(host.display()), detail);
        service_->purgeHost(host.id);
        const bool deleted = store_->remove(host.id);
        QJsonObject result;
        result.insert(QStringLiteral("ok"), deleted);
        result.insert(QStringLiteral("host_id"), host.id);
        return result;
    }

    if (name == QLatin1String("ssh_connect")) {
        const core::Host host = requireHost(args);
        confirmWrite(QStringLiteral("连接 SSH 主机「%1」").arg(host.display()), hostDetail(host));
        return service_->connect(host.id);
    }

    if (name == QLatin1String("ssh_disconnect")) {
        const QString sessionId = requireString(args, QStringLiteral("session_id"));
        QJsonObject detail;
        detail.insert(QStringLiteral("会话"), sessionId);
        confirmWrite(QStringLiteral("断开 SSH 会话"), detail);
        QJsonObject result;
        result.insert(QStringLiteral("ok"), service_->disconnect(sessionId));
        result.insert(QStringLiteral("session_id"), sessionId);
        return result;
    }

    if (name == QLatin1String("ssh_exec")) {
        const QString command = requireString(args, QStringLiteral("command"));
        const QString hostId = args.value(QStringLiteral("host_id")).toString().trimmed();
        const QString sessionId = args.value(QStringLiteral("session_id")).toString().trimmed();
        if (hostId.isEmpty() && sessionId.isEmpty())
            throw ToolError(QStringLiteral("需要提供 host_id 或 session_id"));

        QString label;
        if (!hostId.isEmpty()) {
            label = findHost(hostId).display();
        } else {
            const QJsonArray sessions = service_->listSessions();
            for (const QJsonValue &value : sessions) {
                const QJsonObject session = value.toObject();
                if (session.value(QStringLiteral("session_id")).toString() == sessionId) {
                    label = session.value(QStringLiteral("host_name")).toString();
                    break;
                }
            }
            if (label.isEmpty())
                label = sessionId;
        }
        const double timeout = std::max(1.0, std::min(args.value(QStringLiteral("timeout")).toDouble(60), 600.0));
        QJsonObject detail;
        detail.insert(QStringLiteral("主机"), label);
        detail.insert(QStringLiteral("命令"), command);
        detail.insert(QStringLiteral("超时(秒)"), timeout);
        confirmWrite(QStringLiteral("在「%1」执行远程命令").arg(label), detail);

        if (!hostId.isEmpty())
            return service_->execute(command, hostId, QString(), timeout).toJson();
        return service_->execute(command, QString(), sessionId, timeout).toJson();
    }

    if (name == QLatin1String("ssh_sftp_upload")) {
        const core::Host host = requireHost(args);
        const QString localPath = requireString(args, QStringLiteral("local_path"));
        const QString remotePath = requireString(args, QStringLiteral("remote_path"));
        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("本地"), localPath);
        detail.insert(QStringLiteral("远端"), remotePath);
        confirmWrite(QStringLiteral("上传文件到「%1」").arg(host.display()), detail);
        return service_->sftpUpload(host.id, localPath, remotePath);
    }

    if (name == QLatin1String("ssh_sftp_download")) {
        const core::Host host = requireHost(args);
        const QString remotePath = requireString(args, QStringLiteral("remote_path"));
        const QString localPath = requireString(args, QStringLiteral("local_path"));
        const QString target = core::expandUser(localPath);
        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("远端"), remotePath);
        detail.insert(QStringLiteral("本地"), target);
        if (QFileInfo::exists(target))
            detail.insert(QStringLiteral("⚠ 覆盖"), QStringLiteral("本地已存在同名文件，将被覆盖"));
        confirmWrite(QStringLiteral("从「%1」下载文件").arg(host.display()), detail);
        return service_->sftpDownload(host.id, remotePath, target);
    }

    if (name == QLatin1String("ssh_sftp_write")) {
        const core::Host host = requireHost(args);
        const QString path = requireString(args, QStringLiteral("path"));
        const QString content = args.value(QStringLiteral("content")).toString();
        const bool append = args.value(QStringLiteral("append")).toBool(false);
        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("远端文件"), path);
        detail.insert(QStringLiteral("模式"), append ? QStringLiteral("追加") : QStringLiteral("覆盖"));
        detail.insert(QStringLiteral("字节数"), content.toUtf8().size());
        confirmWrite(QStringLiteral("写入「%1」上的远端文件").arg(host.display()), detail);
        return service_->sftpWrite(host.id, path, content, append);
    }

    if (name == QLatin1String("ssh_sftp_mkdir")) {
        const core::Host host = requireHost(args);
        const QString path = requireString(args, QStringLiteral("path"));
        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("目录"), path);
        confirmWrite(QStringLiteral("在「%1」创建目录").arg(host.display()), detail);
        service_->sftpMkdir(host.id, path);
        QJsonObject result;
        result.insert(QStringLiteral("ok"), true);
        result.insert(QStringLiteral("path"), path);
        return result;
    }

    if (name == QLatin1String("ssh_sftp_delete")) {
        const core::Host host = requireHost(args);
        const QString path = requireString(args, QStringLiteral("path"));
        const bool recursive = args.value(QStringLiteral("recursive")).toBool(false);
        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("路径"), path);
        detail.insert(QStringLiteral("递归"), recursive);
        detail.insert(QStringLiteral("警告"), QStringLiteral("删除后不可恢复"));
        confirmWrite(QStringLiteral("删除「%1」上的远端路径").arg(host.display()), detail);
        const int removed = service_->sftpRemove(host.id, path, recursive);
        QJsonObject result;
        result.insert(QStringLiteral("ok"), true);
        result.insert(QStringLiteral("path"), path);
        result.insert(QStringLiteral("removed"), removed);
        return result;
    }

    if (name == QLatin1String("ssh_tunnel_start")) {
        const core::Host host = requireHost(args);
        const QString remoteHost = requireString(args, QStringLiteral("remote_host"));
        const int remotePort = args.value(QStringLiteral("remote_port")).toInt(0);
        const int localPort = args.value(QStringLiteral("local_port")).toInt(0);
        QJsonObject detail = hostDetail(host);
        detail.insert(QStringLiteral("本地监听"), QStringLiteral("127.0.0.1:%1").arg(localPort));
        detail.insert(QStringLiteral("目标"), QStringLiteral("%1:%2").arg(remoteHost).arg(remotePort));
        confirmWrite(QStringLiteral("为「%1」建立本地端口转发").arg(host.display()), detail);
        return service_->tunnelStart(host.id, localPort, remoteHost, remotePort);
    }

    if (name == QLatin1String("ssh_tunnel_stop")) {
        const QString tunnelId = requireString(args, QStringLiteral("tunnel_id"));
        QJsonObject detail;
        detail.insert(QStringLiteral("隧道"), tunnelId);
        confirmWrite(QStringLiteral("停止本地端口转发"), detail);
        QJsonObject result;
        result.insert(QStringLiteral("ok"), service_->tunnelStop(tunnelId));
        result.insert(QStringLiteral("tunnel_id"), tunnelId);
        return result;
    }

    throw ToolError(QStringLiteral("未知工具: %1").arg(name));
}

} // namespace mcp
