#pragma once

#include "core/host.h"

#include <QJsonArray>
#include <QString>
#include <QVector>

#include <stdexcept>

namespace core {

class StoreError : public std::runtime_error {
public:
    explicit StoreError(const QString &message)
        : std::runtime_error(message.toStdString())
    {
    }
};

class FileLock {
public:
    explicit FileLock(const QString &path, double timeoutSeconds = 8.0);
    ~FileLock();
    FileLock(const FileLock &) = delete;
    FileLock &operator=(const FileLock &) = delete;

private:
    void *handle_ = nullptr;
};

class HostStore {
public:
    explicit HostStore(QString path = QString());

    QString path() const { return path_; }

    QVector<Host> listHosts() const;
    Host get(const QString &hostId) const;
    QVector<Host> find(const QString &query) const;

    Host add(Host host);
    Host update(Host host);
    bool remove(const QString &hostId);

private:
    QJsonArray readRecords() const;
    void writeRecords(const QJsonArray &records) const;
    QString quarantineCorrupt() const;

    QString path_;
};

} // namespace core
