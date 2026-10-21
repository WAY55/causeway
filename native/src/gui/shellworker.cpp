#include "gui/shellworker.h"

#include "core/log.h"
#include "ssh/shellsession.h"

#include <QMetaObject>
#include <QPointer>
#include <QThread>

#include <thread>

namespace gui {

ShellWorker::ShellWorker(QObject *parent)
    : QObject(parent)
{
}

ShellWorker::~ShellWorker()
{
    close();
}

void ShellWorker::open(std::shared_ptr<ssh::SshService> service, const QString &hostId, int cols,
                       int rows)
{
    close();

    QPointer<ShellWorker> guard(this);

    auto dataHandler = [guard](const QByteArray &chunk) {
        if (!guard)
            return;
        QMetaObject::invokeMethod(
            guard.data(),
            [guard, chunk] {
                if (guard)
                    emit guard->dataReceived(chunk);
            },
            Qt::QueuedConnection);
    };
    auto closedHandler = [guard] {
        if (!guard)
            return;
        QMetaObject::invokeMethod(
            guard.data(),
            [guard] {
                if (guard)
                    emit guard->closedSignal();
            },
            Qt::QueuedConnection);
    };

    std::thread([guard, hostId, cols, rows, service, dataHandler, closedHandler] {
        try {
            auto shell = service->openShell(hostId, cols, rows, dataHandler, closedHandler);
            if (!guard) {
                shell->stop();
                return;
            }
            {
                std::lock_guard<std::mutex> lock(guard->mutex_);
                guard->shell_ = shell;
            }
            QMetaObject::invokeMethod(
                guard.data(),
                [guard] {
                    if (guard)
                        emit guard->opened();
                },
                Qt::QueuedConnection);
        } catch (const std::exception &error) {
            core::logWarning(QStringLiteral("shell: open failed: %1")
                                 .arg(QString::fromUtf8(error.what())));
            if (!guard)
                return;
            const QString message = QString::fromUtf8(error.what());
            QMetaObject::invokeMethod(
                guard.data(),
                [guard, message] {
                    if (guard)
                        emit guard->failed(message);
                },
                Qt::QueuedConnection);
        }
    }).detach();
}

void ShellWorker::send(const QByteArray &payload)
{
    std::lock_guard<std::mutex> guard(mutex_);
    if (shell_)
        shell_->send(payload);
}

void ShellWorker::resize(int cols, int rows)
{
    std::lock_guard<std::mutex> guard(mutex_);
    if (shell_)
        shell_->resize(cols, rows);
}

void ShellWorker::close()
{
    std::shared_ptr<ssh::ShellSession> shell;
    {
        std::lock_guard<std::mutex> guard(mutex_);
        shell = shell_;
        shell_.reset();
    }
    if (shell)
        shell->stop();
}

bool ShellWorker::isOpen() const
{
    std::lock_guard<std::mutex> guard(mutex_);
    return shell_ && !shell_->closed();
}

} // namespace gui
