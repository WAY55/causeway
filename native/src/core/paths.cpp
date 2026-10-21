#include "core/paths.h"

#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QRandomGenerator>
#include <QRegularExpression>
#include <QThread>

#include <windows.h>

#include <stdexcept>

namespace core {

namespace {

QString pidString()
{
    return QString::number(static_cast<qulonglong>(GetCurrentProcessId()));
}

} // namespace

QString appDir()
{
    QString override = qEnvironmentVariable("CAUSEWAY_HOME");
    if (override.isEmpty())
        override = qEnvironmentVariable("SSHMCP_HOME");
    if (!override.isEmpty())
        return QDir::cleanPath(expandUser(override));
    QString base = qEnvironmentVariable("APPDATA");
    if (base.isEmpty())
        base = QDir::homePath() + "/AppData/Roaming";
    return QDir(base).filePath(QStringLiteral("ssh-mcp"));
}

QString hostsFile()
{
    return QDir(appDir()).filePath(QStringLiteral("hosts.json"));
}

QString knownHostsFile()
{
    return QDir(appDir()).filePath(QStringLiteral("known_hosts"));
}

QString configFile()
{
    return QDir(appDir()).filePath(QStringLiteral("config.json"));
}

QString runtimeFile()
{
    return QDir(appDir()).filePath(QStringLiteral("runtime.json"));
}

QString logDir()
{
    return QDir(appDir()).filePath(QStringLiteral("logs"));
}

QString logFile()
{
    return QDir(logDir()).filePath(QStringLiteral("causeway.log"));
}

QString ensureAppDir()
{
    const QString root = appDir();
    QDir().mkpath(root);
    QDir().mkpath(logDir());
    return root;
}

void atomicWrite(const QString &path, const QByteArray &data)
{
    const QFileInfo info(path);
    QDir().mkpath(info.absolutePath());
    const QString tmp = info.absolutePath() + QLatin1Char('/') + QLatin1Char('.') + info.fileName()
        + QLatin1Char('.') + pidString() + QStringLiteral(".tmp");

    {
        QFile out(tmp);
        if (!out.open(QIODevice::WriteOnly | QIODevice::Truncate))
            throw std::runtime_error(QStringLiteral("无法写入临时文件: %1").arg(tmp).toStdString());
        if (out.write(data) != data.size()) {
            out.close();
            QFile::remove(tmp);
            throw std::runtime_error(QStringLiteral("写入失败: %1").arg(tmp).toStdString());
        }
        out.flush();
        out.close();
    }

    const std::wstring src = QDir::toNativeSeparators(tmp).toStdWString();
    const std::wstring dst = QDir::toNativeSeparators(path).toStdWString();
    bool moved = false;
    for (int attempt = 0; attempt < 6; ++attempt) {
        if (MoveFileExW(src.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING)) {
            moved = true;
            break;
        }
        QThread::msleep(static_cast<unsigned long>(50 * (attempt + 1)));
    }
    if (!moved) {
        QFile::remove(tmp);
        throw std::runtime_error(
            QStringLiteral("文件写入失败: %1（错误 %2）").arg(path).arg(GetLastError()).toStdString());
    }
}

QString expandUser(const QString &path)
{
    if (path.isEmpty())
        return path;
    QString result = path;
    if (result.startsWith(QLatin1Char('~'))) {
        const QString home = QDir::homePath();
        result = home + result.mid(1);
    }
    static const QRegularExpression variable(QStringLiteral("%([A-Za-z_][A-Za-z0-9_]*)%"));
    QString expanded;
    int last = 0;
    auto it = variable.globalMatch(result);
    while (it.hasNext()) {
        const auto match = it.next();
        expanded += result.mid(last, match.capturedStart() - last);
        const QString name = match.captured(1);
        const QString value = qEnvironmentVariable(name.toLocal8Bit().constData());
        expanded += value.isEmpty() ? match.captured(0) : value;
        last = match.capturedEnd();
    }
    expanded += result.mid(last);
    return QDir::cleanPath(expanded);
}

QString newId()
{
    static thread_local QRandomGenerator generator(QRandomGenerator::securelySeeded());
    QString result;
    result.reserve(12);
    static const char *digits = "0123456789abcdef";
    for (int i = 0; i < 12; ++i)
        result.append(QLatin1Char(digits[generator.bounded(16)]));
    return result;
}

QString isoFromMs(qint64 ms)
{
    return QDateTime::fromMSecsSinceEpoch(ms, Qt::UTC).toString(Qt::ISODate);
}

QString isoNow()
{
    return isoFromMs(nowMs());
}

qint64 nowMs()
{
    return QDateTime::currentMSecsSinceEpoch();
}

QString userAgentString()
{
    return QStringLiteral("Causeway");
}

} // namespace core
