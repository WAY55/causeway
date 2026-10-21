#pragma once

#include <QColor>
#include <QString>

namespace gui {

const char *background();
const char *panel();
const char *textColor();
const char *mutedColor();
const char *accentColor();
const char *dangerColor();
const char *terminalBackground();
const char *terminalForeground();

QString qss();

} // namespace gui
