#include "gui/terminalview.h"

#include "gui/theme.h"

#include <QApplication>
#include <QClipboard>
#include <QFontMetrics>
#include <QKeyEvent>
#include <QMouseEvent>
#include <QPainter>
#include <QResizeEvent>
#include <QStringList>
#include <QWheelEvent>

#include <algorithm>

namespace gui {

namespace {

constexpr int kMaxHistoryLines = 5000;

const QRgb kPalette[16] = {
    qRgb(0x2b, 0x2b, 0x2b), qRgb(0xf4, 0x87, 0x71), qRgb(0x89, 0xd1, 0x85), qRgb(0xdc, 0xdc, 0xaa),
    qRgb(0x56, 0x9c, 0xd6), qRgb(0xc5, 0x86, 0xc0), qRgb(0x4e, 0xc9, 0xb0), qRgb(0xe8, 0xe8, 0xe8),
    qRgb(0x7a, 0x7a, 0x7a), qRgb(0xff, 0x8b, 0x7e), qRgb(0xa6, 0xe3, 0xa1), qRgb(0xf2, 0xe6, 0xa0),
    qRgb(0x7c, 0xb8, 0xf7), qRgb(0xe0, 0xa6, 0xd9), qRgb(0x7f, 0xe3, 0xd4), qRgb(0xff, 0xff, 0xff),
};

const QRgb kDefaultForeground = qRgb(0xd4, 0xd4, 0xd4);

QRgb color256(int index)
{
    if (index < 0)
        return kDefaultForeground;
    if (index < 16)
        return kPalette[index];
    if (index < 232) {
        static const int levels[6] = {0, 95, 135, 175, 215, 255};
        const int value = index - 16;
        return qRgb(levels[(value / 36) % 6], levels[(value / 6) % 6], levels[value % 6]);
    }
    if (index < 256) {
        const int gray = 8 + (index - 232) * 10;
        return qRgb(gray, gray, gray);
    }
    return kDefaultForeground;
}

QVector<int> parseNumbers(const QString &text)
{
    QVector<int> values;
    const QStringList parts = text.split(QLatin1Char(';'));
    for (const QString &part : parts) {
        if (part.isEmpty()) {
            values.append(0);
            continue;
        }
        bool ok = false;
        const int value = part.toInt(&ok);
        values.append(ok ? value : 0);
    }
    return values;
}

} // namespace

TerminalView::TerminalView(QWidget *parent)
    : QWidget(parent)
{
    setFocusPolicy(Qt::StrongFocus);
    setMinimumSize(320, 200);
    setAttribute(Qt::WA_OpaquePaintEvent, true);
    setAutoFillBackground(false);

    font_.setFamily(QStringLiteral("Consolas"));
    font_.setStyleHint(QFont::Monospace);
    font_.setPixelSize(14);
    boldFont_ = font_;
    boldFont_.setBold(true);

    const QFontMetrics metrics(font_);
    charWidth_ = std::max(6, metrics.horizontalAdvance(QLatin1Char('M')));
    lineHeight_ = std::max(14, metrics.height());
    ascent_ = metrics.ascent();

    buffer_ = &mainBuffer_;
    recomputeGrid();
    resetScreen();
}

void TerminalView::resetBuffer(Buffer &buffer)
{
    buffer.clear();
    buffer.reserve(rows_);
    for (int row = 0; row < rows_; ++row) {
        Line line(cols_);
        for (int col = 0; col < cols_; ++col)
            line[col] = Cell();
        buffer.append(line);
    }
}

void TerminalView::resetScreen()
{
    rows_ = std::max(5, rows_);
    cols_ = std::max(20, cols_);
    mainBuffer_.clear();
    altBuffer_.clear();
    resetBuffer(mainBuffer_);
    cursorX_ = 0;
    cursorY_ = 0;
    scrollTop_ = 0;
    scrollBottom_ = rows_ - 1;
    wrapPending_ = false;
    cursorVisible_ = true;
    alternate_ = false;
    buffer_ = &mainBuffer_;
    pendingBytes_.clear();
    escapeBuffer_.clear();
    escapeState_ = 0;
    pen_ = Cell();
    history_.clear();
    viewOffset_ = 0;
    selectionStart_ = QPoint(-1, -1);
    selectionEnd_ = QPoint(-1, -1);
    selecting_ = false;
    update();
}

void TerminalView::setConnected(bool connected, const QString &status)
{
    connected_ = connected;
    if (!status.isNull())
        status_ = status;
    if (connected_)
        setFocus();
    update();
}

void TerminalView::setStatusText(const QString &text)
{
    status_ = text;
    update();
}

void TerminalView::recomputeGrid()
{
    const int newCols = std::max(20, width() / std::max(1, charWidth_));
    const int newRows = std::max(5, height() / std::max(1, lineHeight_));
    if (newCols == cols_ && newRows == rows_)
        return;

    auto resizeBuffer = [&](Buffer &buffer) {
        buffer.resize(newRows);
        for (int row = 0; row < newRows; ++row) {
            Line &line = buffer[row];
            const int previous = line.size();
            line.resize(newCols);
            if (previous < newCols) {
                for (int col = previous; col < newCols; ++col)
                    line[col] = Cell();
            }
        }
    };
    resizeBuffer(mainBuffer_);
    if (!altBuffer_.isEmpty())
        resizeBuffer(altBuffer_);

    cols_ = newCols;
    rows_ = newRows;
    scrollTop_ = 0;
    scrollBottom_ = rows_ - 1;
    clampCursor();
    emit resized(cols_, rows_);
}

void TerminalView::feed(const QByteArray &data)
{
    if (data.isEmpty())
        return;
    pendingBytes_.append(data);

    int usable = 0;
    while (usable < pendingBytes_.size()) {
        const unsigned char byte = static_cast<unsigned char>(pendingBytes_.at(usable));
        int needed = 1;
        if (byte < 0x80)
            needed = 1;
        else if ((byte & 0xE0) == 0xC0)
            needed = 2;
        else if ((byte & 0xF0) == 0xE0)
            needed = 3;
        else if ((byte & 0xF8) == 0xF0)
            needed = 4;
        if (usable + needed > pendingBytes_.size())
            break;
        usable += needed;
    }
    if (usable == 0) {
        update();
        return;
    }

    const QByteArray chunk = pendingBytes_.left(usable);
    pendingBytes_.remove(0, usable);
    const QString text = QString::fromUtf8(chunk);
    for (const QChar character : text)
        handleChar(character);
    update();
}

void TerminalView::handleChar(QChar ch)
{
    if (escapeState_ == 1) {
        if (ch == QLatin1Char('[')) {
            escapeState_ = 2;
            escapeBuffer_.clear();
            return;
        }
        if (ch == QLatin1Char(']')) {
            escapeState_ = 3;
            escapeBuffer_.clear();
            return;
        }
        if (ch == QLatin1Char('(') || ch == QLatin1Char(')')) {
            escapeState_ = 4;
            return;
        }
        if (ch == QLatin1Char('7')) {
            savedX_ = cursorX_;
            savedY_ = cursorY_;
            escapeState_ = 0;
            return;
        }
        if (ch == QLatin1Char('8')) {
            cursorX_ = savedX_;
            cursorY_ = savedY_;
            clampCursor();
            escapeState_ = 0;
            return;
        }
        escapeState_ = 0;
        return;
    }
    if (escapeState_ == 2) {
        const ushort code = ch.unicode();
        if (code >= 0x40 && code <= 0x7e) {
            escapeState_ = 0;
            handleCsi(escapeBuffer_ + ch);
        } else {
            escapeBuffer_.append(ch);
            if (escapeBuffer_.size() > 64)
                escapeState_ = 0;
        }
        return;
    }
    if (escapeState_ == 3) {
        if (ch == QChar(0x07) || ch == QChar(0x9c)) {
            escapeState_ = 0;
            escapeBuffer_.clear();
        } else if (ch == QChar(0x1b)) {
            escapeState_ = 1;
        }
        return;
    }
    if (escapeState_ == 4) {
        escapeState_ = 0;
        return;
    }

    const ushort code = ch.unicode();
    if (code == 0x1b) {
        escapeState_ = 1;
        return;
    }
    if (code < 0x20 || code == 0x7f) {
        handleControl(ch);
        return;
    }
    putChar(ch);
}

void TerminalView::handleControl(QChar ch)
{
    switch (ch.unicode()) {
    case 0x08:
        if (cursorX_ > 0)
            --cursorX_;
        wrapPending_ = false;
        break;
    case 0x09: {
        const int next = ((cursorX_ / 8) + 1) * 8;
        cursorX_ = std::min(cols_ - 1, next);
        break;
    }
    case 0x0a:
    case 0x0b:
    case 0x0c:
        newLine();
        break;
    case 0x0d:
        cursorX_ = 0;
        wrapPending_ = false;
        break;
    default:
        break;
    }
}

void TerminalView::putChar(QChar ch)
{
    if (wrapPending_) {
        cursorX_ = 0;
        newLine();
        wrapPending_ = false;
    }
    if (cursorY_ < 0 || cursorY_ >= buffer_->size())
        return;
    Line &line = (*buffer_)[cursorY_];
    if (cursorX_ < 0 || cursorX_ >= line.size())
        return;

    Cell &cell = line[cursorX_];
    cell = pen_;
    cell.ch = ch;
    const bool wide = isWideChar(ch) && cursorX_ + 1 < cols_;
    cell.wide = wide;

    if (wide) {
        Cell &continuation = line[cursorX_ + 1];
        continuation = Cell();
        continuation.ch = QChar(0);
    }

    cursorX_ += wide ? 2 : 1;
    if (cursorX_ >= cols_) {
        cursorX_ = cols_ - 1;
        wrapPending_ = true;
    }
}

void TerminalView::newLine()
{
    wrapPending_ = false;
    if (cursorY_ >= scrollBottom_) {
        scrollUp(1);
        cursorY_ = scrollBottom_;
        return;
    }
    if (cursorY_ < rows_ - 1)
        ++cursorY_;
}

void TerminalView::scrollUp(int count)
{
    if (!buffer_ || buffer_->isEmpty())
        return;
    for (int i = 0; i < count; ++i) {
        const int top = std::max(0, scrollTop_);
        const int bottom = std::min(rows_ - 1, scrollBottom_);
        if (top > bottom)
            continue;
        if (!alternate_ && top == 0) {
            history_.append(buffer_->at(top));
            while (history_.size() > kMaxHistoryLines)
                history_.removeFirst();
            viewOffset_ = 0;
        }
        buffer_->removeAt(top);
        Line line(cols_);
        for (int col = 0; col < cols_; ++col)
            line[col] = Cell();
        buffer_->insert(bottom, line);
    }
}

void TerminalView::scrollDown(int count)
{
    if (!buffer_ || buffer_->isEmpty())
        return;
    for (int i = 0; i < count; ++i) {
        const int top = std::max(0, scrollTop_);
        const int bottom = std::min(rows_ - 1, scrollBottom_);
        if (top > bottom)
            continue;
        buffer_->removeAt(bottom);
        Line line(cols_);
        for (int col = 0; col < cols_; ++col)
            line[col] = Cell();
        buffer_->insert(top, line);
    }
}

void TerminalView::clampCursor()
{
    cursorX_ = std::max(0, std::min(cols_ - 1, cursorX_));
    cursorY_ = std::max(0, std::min(rows_ - 1, cursorY_));
}

void TerminalView::eraseLine(int mode)
{
    if (!buffer_ || cursorY_ < 0 || cursorY_ >= buffer_->size())
        return;
    Line &line = (*buffer_)[cursorY_];
    auto blankRange = [&](int from, int to) {
        for (int col = std::max(0, from); col <= std::min(to, cols_ - 1); ++col)
            line[col] = Cell();
    };
    if (mode == 0)
        blankRange(cursorX_, cols_ - 1);
    else if (mode == 1)
        blankRange(0, cursorX_);
    else if (mode == 2)
        blankRange(0, cols_ - 1);
}

void TerminalView::eraseDisplay(int mode)
{
    if (!buffer_)
        return;
    auto blankRow = [&](int row) {
        for (int col = 0; col < cols_; ++col)
            (*buffer_)[row][col] = Cell();
    };
    if (mode == 0) {
        eraseLine(0);
        for (int row = cursorY_ + 1; row < rows_; ++row)
            blankRow(row);
    } else if (mode == 1) {
        eraseLine(1);
        for (int row = 0; row < cursorY_; ++row)
            blankRow(row);
    } else if (mode == 2 || mode == 3) {
        for (int row = 0; row < rows_; ++row)
            blankRow(row);
        if (mode == 2) {
            cursorX_ = 0;
            cursorY_ = 0;
        }
    }
}

void TerminalView::handleSgr(const QString &parameters)
{
    Cell &cell = pen_;
    QVector<int> values = parseNumbers(parameters);
    if (values.isEmpty())
        values.append(0);

    for (int index = 0; index < values.size(); ++index) {
        const int code = values.at(index);
        if (code == 0) {
            cell = Cell();
        } else if (code == 1) {
            cell.bold = true;
        } else if (code == 4) {
            cell.underline = true;
        } else if (code == 7) {
            cell.reverse = true;
        } else if (code == 22) {
            cell.bold = false;
        } else if (code == 24) {
            cell.underline = false;
        } else if (code == 27) {
            cell.reverse = false;
        } else if (code >= 30 && code <= 37) {
            cell.fg = kPalette[code - 30];
        } else if (code == 39) {
            cell.fg = 0;
        } else if (code >= 40 && code <= 47) {
            cell.bg = kPalette[code - 40];
        } else if (code == 49) {
            cell.bg = 0;
        } else if (code >= 90 && code <= 97) {
            cell.fg = kPalette[code - 90 + 8];
        } else if (code >= 100 && code <= 107) {
            cell.bg = kPalette[code - 100 + 8];
        } else if (code == 38 || code == 48) {
            const bool foreground = code == 38;
            if (index + 1 < values.size() && values.at(index + 1) == 5 && index + 2 < values.size()) {
                const QRgb color = color256(values.at(index + 2));
                if (foreground)
                    cell.fg = color;
                else
                    cell.bg = color;
                index += 2;
            } else if (index + 1 < values.size() && values.at(index + 1) == 2
                       && index + 4 < values.size()) {
                const QRgb color = qRgb(values.at(index + 2), values.at(index + 3), values.at(index + 4));
                if (foreground)
                    cell.fg = color;
                else
                    cell.bg = color;
                index += 4;
            }
        }
    }
}

void TerminalView::handleCsi(const QString &sequence)
{
    if (sequence.isEmpty())
        return;
    const QChar final = sequence.at(sequence.size() - 1);
    QString body = sequence.left(sequence.size() - 1);

    bool privateMode = false;
    if (body.startsWith(QLatin1Char('?')) || body.startsWith(QLatin1Char('>'))
        || body.startsWith(QLatin1Char('!'))) {
        privateMode = true;
        body = body.mid(1);
    }
    const QVector<int> values = parseNumbers(body);
    const int first = values.isEmpty() || values.at(0) == 0 ? 1 : values.at(0);

    switch (final.unicode()) {
    case 'A':
        cursorY_ = std::max(scrollTop_, cursorY_ - first);
        break;
    case 'B':
        cursorY_ = std::min(scrollBottom_, cursorY_ + first);
        break;
    case 'C':
        cursorX_ = std::min(cols_ - 1, cursorX_ + first);
        break;
    case 'D':
        cursorX_ = std::max(0, cursorX_ - first);
        break;
    case 'E':
        cursorY_ = std::min(scrollBottom_, cursorY_ + first);
        cursorX_ = 0;
        break;
    case 'F':
        cursorY_ = std::max(scrollTop_, cursorY_ - first);
        cursorX_ = 0;
        break;
    case 'G':
        cursorX_ = std::min(cols_ - 1, first - 1);
        break;
    case 'H':
    case 'f': {
        const int row = values.size() > 0 && values.at(0) > 0 ? values.at(0) - 1 : 0;
        const int col = values.size() > 1 && values.at(1) > 0 ? values.at(1) - 1 : 0;
        cursorY_ = std::min(rows_ - 1, row + scrollTop_);
        cursorX_ = std::min(cols_ - 1, col);
        break;
    }
    case 'd':
        cursorY_ = std::min(rows_ - 1, first - 1 + scrollTop_);
        break;
    case 'J':
        eraseDisplay(values.isEmpty() ? 0 : values.at(0));
        break;
    case 'K':
        eraseLine(values.isEmpty() ? 0 : values.at(0));
        break;
    case 'L':
        if (buffer_) {
            for (int i = 0; i < first; ++i) {
                buffer_->insert(cursorY_, Line(cols_));
                buffer_->removeAt(std::min(rows_, buffer_->size() - 1));
            }
        }
        break;
    case 'M':
        if (buffer_) {
            for (int i = 0; i < first; ++i) {
                buffer_->removeAt(cursorY_);
                buffer_->insert(scrollBottom_, Line(cols_));
            }
        }
        break;
    case 'P':
        if (buffer_ && cursorY_ < buffer_->size()) {
            Line &line = (*buffer_)[cursorY_];
            for (int i = 0; i < first; ++i) {
                if (cursorX_ < line.size())
                    line.removeAt(cursorX_);
            }
            while (line.size() < cols_)
                line.append(Cell());
        }
        break;
    case '@':
        if (buffer_ && cursorY_ < buffer_->size()) {
            Line &line = (*buffer_)[cursorY_];
            for (int i = 0; i < first; ++i)
                line.insert(cursorX_, Cell());
            while (line.size() > cols_)
                line.removeLast();
        }
        break;
    case 'X':
        if (buffer_ && cursorY_ < buffer_->size()) {
            Line &line = (*buffer_)[cursorY_];
            for (int i = 0; i < first && cursorX_ + i < line.size(); ++i)
                line[cursorX_ + i] = Cell();
        }
        break;
    case 'S':
        scrollUp(first);
        break;
    case 'T':
        scrollDown(first);
        break;
    case 'r': {
        const int top = values.size() > 0 && values.at(0) > 0 ? values.at(0) - 1 : 0;
        const int bottom = values.size() > 1 && values.at(1) > 0 ? values.at(1) - 1 : rows_ - 1;
        scrollTop_ = std::max(0, std::min(rows_ - 1, top));
        scrollBottom_ = std::max(scrollTop_, std::min(rows_ - 1, bottom));
        cursorX_ = 0;
        cursorY_ = scrollTop_;
        break;
    }
    case 'm':
        handleSgr(body);
        break;
    case 'h':
    case 'l': {
        const bool enable = final == QLatin1Char('h');
        for (int value : values) {
            if (!privateMode)
                continue;
            if (value == 25) {
                cursorVisible_ = enable;
            } else if (value == 1049 || value == 1047 || value == 47) {
                if (enable && !alternate_) {
                    resetBuffer(altBuffer_);
                    alternate_ = true;
                    buffer_ = &altBuffer_;
                    cursorX_ = 0;
                    cursorY_ = 0;
                } else if (!enable && alternate_) {
                    alternate_ = false;
                    buffer_ = &mainBuffer_;
                    cursorX_ = 0;
                    cursorY_ = 0;
                }
            }
        }
        break;
    }
    case 's':
        savedX_ = cursorX_;
        savedY_ = cursorY_;
        break;
    case 'u':
        cursorX_ = savedX_;
        cursorY_ = savedY_;
        clampCursor();
        break;
    default:
        break;
    }
    clampCursor();
}

void TerminalView::scrollView(int delta)
{
    if (alternate_ || history_.isEmpty())
        return;
    viewOffset_ = std::max(0, std::min(static_cast<int>(history_.size()), viewOffset_ + delta));
    update();
}

void TerminalView::paintEvent(QPaintEvent *event)
{
    Q_UNUSED(event);
    QPainter painter(this);
    painter.fillRect(rect(), QColor(terminalBackground()));
    painter.setFont(font_);

    int startRow = 0;
    int startCol = 0;
    int endRow = 0;
    int endCol = 0;
    const bool selecting = hasSelection() && viewOffset_ == 0;
    if (selecting)
        selectionRange(startRow, startCol, endRow, endCol);

    auto isSelected = [&](int row, int col) {
        if (!selecting)
            return false;
        if (row < startRow || row > endRow)
            return false;
        if (row == startRow && col < startCol)
            return false;
        if (row == endRow && col > endCol)
            return false;
        return true;
    };

    auto drawBuffer = [&](const Buffer &source, int firstRow, int rowCount, int screenRowStart) {
        for (int index = 0; index < rowCount; ++index) {
            const int row = firstRow + index;
            if (row < 0 || row >= source.size())
                continue;
            const int screenRow = screenRowStart + index;
            const int y = screenRow * lineHeight_;
            const Line &line = source.at(row);

            int col = 0;
            while (col < line.size() && col < cols_) {
                const Cell &cell = line.at(col);
                if (cell.ch == QChar(0)) {
                    ++col;
                    continue;
                }

                const bool selected = isSelected(row, col);
                const QRgb fg = cell.reverse ? cell.bg : cell.fg;
                const QRgb bg = selected ? qRgb(0x3b, 0x6f, 0xd4) : (cell.reverse ? cell.fg : cell.bg);

                if (cell.wide) {
                    const int width = charWidth_ * 2;
                    if (bg != 0)
                        painter.fillRect(QRect(col * charWidth_, y, width, lineHeight_), QColor(bg));
                    painter.setFont(cell.bold ? boldFont_ : font_);
                    painter.setPen(QColor(fg != 0 ? fg : kDefaultForeground));
                    painter.setClipRect(QRect(col * charWidth_, y, width, lineHeight_));
                    painter.drawText(col * charWidth_, y + ascent_, QString(cell.ch));
                    painter.setClipping(false);
                    ++col;
                    continue;
                }

                const int start = col;
                QString text;
                while (col < line.size() && col < cols_) {
                    const Cell &other = line.at(col);
                    if (other.wide || other.ch == QChar(0))
                        break;
                    const bool otherSelected = isSelected(row, col);
                    const QRgb otherFg = other.reverse ? other.bg : other.fg;
                    const QRgb otherBg = otherSelected
                        ? qRgb(0x3b, 0x6f, 0xd4)
                        : (other.reverse ? other.fg : other.bg);
                    if (otherFg != fg || otherBg != bg || other.bold != cell.bold
                        || other.underline != cell.underline)
                        break;
                    text.append(other.ch);
                    ++col;
                }

                if (bg != 0)
                    painter.fillRect(
                        QRect(start * charWidth_, y, (col - start) * charWidth_, lineHeight_),
                        QColor(bg));
                if (text.trimmed().isEmpty() && bg == 0)
                    continue;
                painter.setFont(cell.bold ? boldFont_ : font_);
                painter.setPen(QColor(fg != 0 ? fg : kDefaultForeground));
                painter.drawText(start * charWidth_, y + ascent_, text);
                if (cell.underline)
                    painter.drawLine(start * charWidth_, y + lineHeight_ - 2, col * charWidth_,
                                     y + lineHeight_ - 2);
            }
        }
    };

    if (viewOffset_ > 0 && !history_.isEmpty()) {
        const int startIndex = std::max(0, static_cast<int>(history_.size()) - viewOffset_);
        const int count = std::min(rows_, static_cast<int>(history_.size()) - startIndex);
        drawBuffer(history_, startIndex, count, 0);
        if (count < rows_ && buffer_)
            drawBuffer(*buffer_, 0, rows_ - count, count);
    } else if (buffer_) {
        drawBuffer(*buffer_, 0, rows_, 0);
    }

    if (connected_ && hasFocus() && cursorVisible_ && viewOffset_ == 0) {
        const QRect cursorRect(cursorX_ * charWidth_, cursorY_ * lineHeight_, charWidth_, lineHeight_);
        painter.fillRect(cursorRect, QColor(accentColor()));
        if (buffer_ && cursorY_ < buffer_->size() && cursorX_ < cols_) {
            painter.setFont(font_);
            painter.setPen(QColor(terminalBackground()));
            painter.drawText(cursorX_ * charWidth_, cursorY_ * lineHeight_ + ascent_,
                             QString((*buffer_)[cursorY_][cursorX_].ch));
        }
    }

    if (!connected_) {
        painter.setPen(QColor(mutedColor()));
        painter.drawText(rect(), Qt::AlignCenter, status_);
    }
}
void TerminalView::keyPressEvent(QKeyEvent *event)
{
    if (!connected_) {
        QWidget::keyPressEvent(event);
        return;
    }

    const int key = event->key();
    const Qt::KeyboardModifiers modifiers = event->modifiers();
    const bool ctrl = modifiers.testFlag(Qt::ControlModifier);
    const bool shift = modifiers.testFlag(Qt::ShiftModifier);

    if (ctrl && shift && key == Qt::Key_V) {
        const QString text = QApplication::clipboard()->text();
        if (!text.isEmpty()) {
            QString payload = text;
            payload.replace(QStringLiteral("\r\n"), QStringLiteral("\r"));
            payload.replace(QLatin1Char('\n'), QLatin1Char('\r'));
            emit dataInput(payload.toUtf8());
        }
        return;
    }
    if (ctrl && shift && key == Qt::Key_C) {
        copySelection();
        return;
    }
    if (ctrl && (key == Qt::Key_Plus || key == Qt::Key_Equal)) {
        changeFontSize(1);
        return;
    }
    if (ctrl && key == Qt::Key_Minus) {
        changeFontSize(-1);
        return;
    }
    if (ctrl && key == Qt::Key_0) {
        changeFontSize(14 - fontSize_);
        return;
    }
    if (ctrl && key == Qt::Key_Tab) {
        event->ignore();
        return;
    }
    clearSelection();

    if (!(ctrl && key >= Qt::Key_A && key <= Qt::Key_Z)) {
        switch (key) {
        case Qt::Key_Return:
        case Qt::Key_Enter:
            emit dataInput(QByteArray(1, 0x0d));
            return;
        case Qt::Key_Backspace:
            emit dataInput(QByteArray(1, 0x7f));
            return;
        case Qt::Key_Tab:
            emit dataInput(QByteArray(1, 0x09));
            return;
        case Qt::Key_Backtab:
            emit dataInput(QByteArray("\x1b[Z"));
            return;
        case Qt::Key_Escape:
            emit dataInput(QByteArray(1, 0x1b));
            return;
        case Qt::Key_Up:
            emit dataInput(QByteArray("\x1b[A"));
            return;
        case Qt::Key_Down:
            emit dataInput(QByteArray("\x1b[B"));
            return;
        case Qt::Key_Right:
            emit dataInput(QByteArray("\x1b[C"));
            return;
        case Qt::Key_Left:
            emit dataInput(QByteArray("\x1b[D"));
            return;
        case Qt::Key_Home:
            emit dataInput(QByteArray("\x1b[H"));
            return;
        case Qt::Key_End:
            emit dataInput(QByteArray("\x1b[F"));
            return;
        case Qt::Key_Insert:
            emit dataInput(QByteArray("\x1b[2~"));
            return;
        case Qt::Key_Delete:
            emit dataInput(QByteArray("\x1b[3~"));
            return;
        case Qt::Key_PageUp:
            scrollView(rows_ - 1);
            return;
        case Qt::Key_PageDown:
            scrollView(-(rows_ - 1));
            return;
        default:
            break;
        }
    }

    if (ctrl && key >= Qt::Key_A && key <= Qt::Key_Z) {
        emit dataInput(QByteArray(1, static_cast<char>(key - Qt::Key_A + 1)));
        return;
    }

    const QString text = event->text();
    if (!text.isEmpty()) {
        emit dataInput(text.toUtf8());
        return;
    }
    QWidget::keyPressEvent(event);
}

void TerminalView::resizeEvent(QResizeEvent *event)
{
    QWidget::resizeEvent(event);
    recomputeGrid();
}

void TerminalView::mousePressEvent(QMouseEvent *event)
{
    setFocus();
    if (event->button() == Qt::LeftButton && connected_ && viewOffset_ == 0) {
        selecting_ = true;
        selectionStart_ = cellAt(event->pos());
        selectionEnd_ = selectionStart_;
        update();
    }
    QWidget::mousePressEvent(event);
}

void TerminalView::mouseMoveEvent(QMouseEvent *event)
{
    if (selecting_) {
        selectionEnd_ = cellAt(event->pos());
        update();
    }
    QWidget::mouseMoveEvent(event);
}

void TerminalView::mouseReleaseEvent(QMouseEvent *event)
{
    if (selecting_) {
        selecting_ = false;
        selectionEnd_ = cellAt(event->pos());
        update();
    }
    QWidget::mouseReleaseEvent(event);
}

void TerminalView::wheelEvent(QWheelEvent *event)
{
    const int steps = event->angleDelta().y() / 120;
    if (steps != 0)
        scrollView(steps * 3);
    event->accept();
}

bool TerminalView::isWideChar(QChar ch) const
{
    const ushort code = ch.unicode();
    return (code >= 0x1100 && code <= 0x115F) || (code >= 0x2E80 && code <= 0xA4CF)
        || (code >= 0xAC00 && code <= 0xD7A3) || (code >= 0xF900 && code <= 0xFAFF)
        || (code >= 0xFE30 && code <= 0xFE6F) || (code >= 0xFF00 && code <= 0xFF60)
        || (code >= 0xFFE0 && code <= 0xFFE6);
}

QPoint TerminalView::cellAt(const QPoint &position) const
{
    int col = position.x() / std::max(1, charWidth_);
    int row = position.y() / std::max(1, lineHeight_);
    col = std::max(0, std::min(cols_ - 1, col));
    row = std::max(0, std::min(rows_ - 1, row));
    return QPoint(col, row);
}

bool TerminalView::hasSelection() const
{
    return selectionStart_.y() >= 0 && selectionEnd_.y() >= 0
        && selectionStart_ != selectionEnd_;
}

void TerminalView::selectionRange(int &startRow, int &startCol, int &endRow, int &endCol) const
{
    QPoint begin = selectionStart_;
    QPoint end = selectionEnd_;
    if (begin.y() > end.y() || (begin.y() == end.y() && begin.x() > end.x()))
        std::swap(begin, end);
    startRow = begin.y();
    startCol = begin.x();
    endRow = end.y();
    endCol = end.x();
}

QString TerminalView::selectedText() const
{
    if (!hasSelection() || !buffer_)
        return QString();

    int startRow = 0;
    int startCol = 0;
    int endRow = 0;
    int endCol = 0;
    selectionRange(startRow, startCol, endRow, endCol);

    QStringList lines;
    for (int row = startRow; row <= endRow && row < buffer_->size(); ++row) {
        const Line &line = (*buffer_)[row];
        const int from = row == startRow ? startCol : 0;
        const int to = row == endRow ? endCol : cols_ - 1;
        QString text;
        for (int col = from; col <= to && col < line.size(); ++col) {
            const Cell &cell = line.at(col);
            if (cell.ch == QChar(0))
                continue;
            text.append(cell.ch);
        }
        while (text.endsWith(QLatin1Char(' ')))
            text.chop(1);
        lines.append(text);
    }
    return lines.join(QLatin1Char('\n'));
}

void TerminalView::clearSelection()
{
    if (selectionStart_.y() < 0 && selectionEnd_.y() < 0)
        return;
    selectionStart_ = QPoint(-1, -1);
    selectionEnd_ = QPoint(-1, -1);
    selecting_ = false;
    update();
}

void TerminalView::copySelection()
{
    const QString text = selectedText();
    if (!text.isEmpty())
        QApplication::clipboard()->setText(text);
    clearSelection();
}

void TerminalView::changeFontSize(int delta)
{
    const int size = std::max(10, std::min(28, fontSize_ + delta));
    if (size == fontSize_)
        return;
    fontSize_ = size;
    font_.setPixelSize(fontSize_);
    boldFont_.setPixelSize(fontSize_);
    const QFontMetrics metrics(font_);
    charWidth_ = std::max(6, metrics.horizontalAdvance(QLatin1Char('M')));
    lineHeight_ = std::max(12, metrics.height());
    ascent_ = metrics.ascent();
    recomputeGrid();
    update();
}

} // namespace gui
