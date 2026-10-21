#include "core/log.h"

#include "core/paths.h"

#include <QDateTime>
#include <QFile>
#include <QMutex>
#include <QTextStream>

#include <cstdio>

namespace core {

namespace {

QMutex g_mutex;
QString g_component = QStringLiteral("app");
constexpr qint64 kMaxLogBytes = 1000000;

void rotateIfNeeded()
{
    const QString path = logFile();
    QFile file(path);
    if (!file.exists() || file.size() < kMaxLogBytes)
        return;
    for (int index = 2; index >= 1; --index) {
        const QString from = path + QLatin1Char('.') + QString::number(index);
        const QString to = path + QLatin1Char('.') + QString::number(index + 1);
        if (QFile::exists(from)) {
            QFile::remove(to);
            QFile::rename(from, to);
        }
    }
    QFile::remove(path + QStringLiteral(".1"));
    QFile::rename(path, path + QStringLiteral(".1"));
}

void writeLine(const char *level, const QString &message)
{
    const QString line = QStringLiteral("%1 %2 %3.%4: %5\n")
                             .arg(QDateTime::currentDateTime().toString(QStringLiteral("yyyy-MM-dd HH:mm:ss")),
                                  QLatin1String(level), QStringLiteral("causeway"), g_component, message);
    const QByteArray utf8 = line.toUtf8();

    QMutexLocker locker(&g_mutex);
    rotateIfNeeded();
    QFile file(logFile());
    if (file.open(QIODevice::WriteOnly | QIODevice::Append)) {
        file.write(utf8);
        file.close();
    }
#ifndef NDEBUG
    std::fputs(utf8.constData(), stderr);
#endif
}

} // namespace

void initLogging(const QString &component)
{
    QMutexLocker locker(&g_mutex);
    g_component = component;
}

void logInfo(const QString &message)
{
    writeLine("INFO", message);
}

void logWarning(const QString &message)
{
    writeLine("WARNING", message);
}

void logError(const QString &message)
{
    writeLine("ERROR", message);
}

} // namespace core
