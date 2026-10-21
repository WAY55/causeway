#pragma once

#include <QByteArray>
#include <QChar>
#include <QColor>
#include <QFont>
#include <QPoint>
#include <QString>
#include <QVector>
#include <QWidget>

namespace gui {

class TerminalView : public QWidget {
    Q_OBJECT
public:
    explicit TerminalView(QWidget *parent = nullptr);

    void setConnected(bool connected, const QString &status = QString());
    void setStatusText(const QString &text);
    void feed(const QByteArray &data);
    void resetScreen();
    QSize gridSize() const { return QSize(cols_, rows_); }

signals:
    void dataInput(const QByteArray &data);
    void resized(int cols, int rows);

protected:
    void paintEvent(QPaintEvent *event) override;
    void keyPressEvent(QKeyEvent *event) override;
    void resizeEvent(QResizeEvent *event) override;
    void mousePressEvent(QMouseEvent *event) override;
    void mouseMoveEvent(QMouseEvent *event) override;
    void mouseReleaseEvent(QMouseEvent *event) override;
    void wheelEvent(QWheelEvent *event) override;

private:
    struct Cell {
        QChar ch = QLatin1Char(' ');
        QRgb fg = 0;
        QRgb bg = 0;
        bool bold = false;
        bool underline = false;
        bool reverse = false;
        bool wide = false;
    };
    using Line = QVector<Cell>;
    using Buffer = QVector<Line>;

    void resetBuffer(Buffer &buffer);
    void recomputeGrid();
    void handleChar(QChar ch);
    void handleControl(QChar ch);
    void handleCsi(const QString &sequence);
    void handleSgr(const QString &parameters);
    void putChar(QChar ch);
    void newLine();
    void scrollUp(int count);
    void scrollDown(int count);
    void eraseLine(int mode);
    void eraseDisplay(int mode);
    void clampCursor();
    void scrollView(int delta);

    bool isWideChar(QChar ch) const;
    QPoint cellAt(const QPoint &position) const;
    bool hasSelection() const;
    void selectionRange(int &startRow, int &startCol, int &endRow, int &endCol) const;
    QString selectedText() const;
    void clearSelection();
    void copySelection();
    void changeFontSize(int delta);

    Cell pen_;
    Buffer mainBuffer_;
    Buffer altBuffer_;
    Buffer *buffer_ = nullptr;
    QVector<Line> history_;

    int cols_ = 100;
    int rows_ = 30;
    int cursorX_ = 0;
    int cursorY_ = 0;
    int scrollTop_ = 0;
    int scrollBottom_ = 0;
    int savedX_ = 0;
    int savedY_ = 0;
    int viewOffset_ = 0;

    bool wrapPending_ = false;
    bool cursorVisible_ = true;
    bool alternate_ = false;
    bool connected_ = false;
    QString status_ = QStringLiteral("选择主机后点击“连接”");

    bool selecting_ = false;
    QPoint selectionStart_{-1, -1};
    QPoint selectionEnd_{-1, -1};

    int fontSize_ = 14;
    QByteArray pendingBytes_;
    QString escapeBuffer_;
    int escapeState_ = 0;

    QFont font_;
    QFont boldFont_;
    int charWidth_ = 8;
    int lineHeight_ = 16;
    int ascent_ = 12;
};

} // namespace gui
