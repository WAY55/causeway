#pragma once

#include <QByteArray>
#include <QString>

namespace core {

QString appDir();
QString hostsFile();
QString knownHostsFile();
QString configFile();
QString runtimeFile();
QString logDir();
QString logFile();
QString ensureAppDir();

void atomicWrite(const QString &path, const QByteArray &data);

QString expandUser(const QString &path);
QString newId();
QString isoFromMs(qint64 ms);
QString isoNow();
qint64 nowMs();
QString userAgentString();

} // namespace core
