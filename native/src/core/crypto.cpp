#include "core/crypto.h"

#include <QByteArray>
#include <QString>

#include <windows.h>
#include <wincrypt.h>

#include <stdexcept>

namespace core {

namespace {

const char *kPrefix = "dpapi:";

QString lastErrorText(const QString &what)
{
    return QStringLiteral("%1 失败: %2").arg(what).arg(GetLastError());
}

DATA_BLOB makeBlob(const QByteArray &data)
{
    DATA_BLOB blob;
    blob.cbData = static_cast<DWORD>(data.size());
    blob.pbData = reinterpret_cast<BYTE *>(const_cast<char *>(data.constData()));
    return blob;
}

} // namespace

QString protect(const QString &secret)
{
    if (secret.isEmpty())
        return QString();

    const QByteArray utf8 = secret.toUtf8();
    DATA_BLOB input = makeBlob(utf8);
    DATA_BLOB output{};
    const wchar_t description[] = L"ssh-mcp";
    if (!CryptProtectData(&input, description, nullptr, nullptr, nullptr,
                          CRYPTPROTECT_UI_FORBIDDEN, &output)) {
        throw CryptoError(lastErrorText(QStringLiteral("CryptProtectData")));
    }
    const QByteArray raw(reinterpret_cast<const char *>(output.pbData), static_cast<int>(output.cbData));
    LocalFree(output.pbData);
    return QString::fromLatin1(kPrefix) + QString::fromLatin1(raw.toBase64());
}

QString unprotect(const QString &token)
{
    if (token.isEmpty())
        return QString();
    if (!token.startsWith(QLatin1String(kPrefix)))
        return token;

    const QByteArray encoded = token.mid(6).toLatin1();
    const QByteArray raw = QByteArray::fromBase64(encoded);
    if (raw.isEmpty() && !encoded.isEmpty())
        throw CryptoError(QStringLiteral("密文格式无效"));

    DATA_BLOB input = makeBlob(raw);
    DATA_BLOB output{};
    if (!CryptUnprotectData(&input, nullptr, nullptr, nullptr, nullptr,
                            CRYPTPROTECT_UI_FORBIDDEN, &output)) {
        throw CryptoError(lastErrorText(QStringLiteral("CryptUnprotectData")));
    }
    const QByteArray plain(reinterpret_cast<const char *>(output.pbData), static_cast<int>(output.cbData));
    LocalFree(output.pbData);
    return QString::fromUtf8(plain);
}

} // namespace core
