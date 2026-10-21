#pragma once

#include <QString>

namespace core {

void initLogging(const QString &component);
void logInfo(const QString &message);
void logWarning(const QString &message);
void logError(const QString &message);

} // namespace core
