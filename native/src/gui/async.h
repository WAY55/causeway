#pragma once

#include <QMetaObject>
#include <QObject>
#include <QPointer>
#include <QString>

#include <functional>
#include <thread>

namespace gui {

inline void runAsync(QObject *context, std::function<void()> work, std::function<void()> onSuccess,
                     std::function<void(const QString &)> onError)
{
    QPointer<QObject> guard(context);
    std::thread([guard, work = std::move(work), onSuccess = std::move(onSuccess),
                 onError = std::move(onError)] {
        bool ok = true;
        QString error;
        try {
            work();
        } catch (const std::exception &exception) {
            ok = false;
            error = QString::fromUtf8(exception.what());
        } catch (...) {
            ok = false;
            error = QStringLiteral("未知错误");
        }
        if (!guard)
            return;
        QMetaObject::invokeMethod(
            guard.data(),
            [guard, ok, error, onSuccess, onError] {
                if (!guard)
                    return;
                if (ok) {
                    if (onSuccess)
                        onSuccess();
                } else if (onError) {
                    onError(error);
                }
            },
            Qt::QueuedConnection);
    }).detach();
}

} // namespace gui
