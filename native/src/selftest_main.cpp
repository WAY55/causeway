#include "core/log.h"
#include "core/paths.h"
#include "core/store.h"
#include "ssh/shellsession.h"
#include "ssh/sshservice.h"

#include <QCoreApplication>
#include <QThread>

#include <cstdio>
#include <memory>
#include <mutex>

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    core::ensureAppDir();
    core::initLogging(QStringLiteral("selftest"));

    auto store = std::make_shared<core::HostStore>();
    auto service = std::make_shared<ssh::SshService>(store);

    QVector<core::Host> hosts;
    try {
        hosts = store->listHosts();
    } catch (const std::exception &error) {
        std::printf("store_error=%s\n", error.what());
        return 2;
    }
    if (hosts.isEmpty()) {
        std::printf("no_hosts=1\n");
        return 2;
    }

    const core::Host host = hosts.first();
    std::printf("host=%s\n", host.endpoint().toUtf8().constData());

    try {
        auto shell = service->openShell(host.id, 80, 24);
        QByteArray received;
        std::mutex guard;
        shell->onData = [&received, &guard](const QByteArray &chunk) {
            std::lock_guard<std::mutex> lock(guard);
            received.append(chunk);
        };

        shell->send(QByteArray("whoami\r"));
        for (int i = 0; i < 120; ++i) {
            {
                std::lock_guard<std::mutex> lock(guard);
                if (received.contains("tester"))
                    break;
            }
            QThread::msleep(25);
        }
        shell->resize(100, 30);
        QThread::msleep(100);

        QByteArray snapshot;
        {
            std::lock_guard<std::mutex> lock(guard);
            snapshot = received;
        }
        std::printf("shell_bytes=%d\n", snapshot.size());
        std::printf("shell_output=%s\n", snapshot.constData());
        shell->stop();
        std::printf("shell_closed=1\n");
    } catch (const std::exception &error) {
        std::printf("shell_error=%s\n", error.what());
        service->closeAll();
        return 3;
    }

    service->closeAll();
    return 0;
}
