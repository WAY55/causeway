#pragma once

#include <QString>

#include <stdexcept>

namespace core {

class CryptoError : public std::runtime_error {
public:
    explicit CryptoError(const QString &message)
        : std::runtime_error(message.toStdString())
    {
    }
};

QString protect(const QString &secret);
QString unprotect(const QString &token);

} // namespace core
