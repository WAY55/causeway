cmake_minimum_required(VERSION 3.20)

project(Causeway VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTORCC ON)
set(CMAKE_INCLUDE_CURRENT_DIR ON)

if(MSVC)
    add_compile_options(/utf-8 /W3 /MP /permissive-)
    add_compile_definitions(_CRT_SECURE_NO_WARNINGS UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
endif()

find_package(Qt5 5.15 REQUIRED COMPONENTS Core Gui Widgets Network Concurrent)
find_package(libssh2 CONFIG REQUIRED)

# 图标与版本资源：由 assets/causeway.rc.in 生成，供 exe 内嵌 VERSIONINFO 与图标
file(TO_NATIVE_PATH "${CMAKE_CURRENT_SOURCE_DIR}/assets/causeway.ico" ICON_PATH)
string(REPLACE "\\" "\\\\" ICON_PATH "${ICON_PATH}")
string(REPLACE "." "," VERSION_COMMA "${PROJECT_VERSION}")
set(VERSION_COMMA "${VERSION_COMMA},0")
configure_file("${CMAKE_CURRENT_SOURCE_DIR}/assets/causeway.rc.in"
               "${CMAKE_BINARY_DIR}/causeway.rc" @ONLY)

set(CORE_SOURCES
    src/core/paths.cpp
    src/core/settings.cpp
    src/core/crypto.cpp
    src/core/host.cpp
    src/core/store.cpp
    src/core/log.cpp
)

set(SSH_SOURCES
    src/ssh/sshconnection.cpp
    src/ssh/sshservice.cpp
    src/ssh/shellsession.cpp
    src/ssh/tunnel.cpp
)

set(MCP_SOURCES
    src/mcp/tools.cpp
    src/mcp/protocol.cpp
    src/mcp/httpserver.cpp
    src/mcp/confirm.cpp
)

set(GUI_SOURCES
    src/gui/theme.cpp
    src/gui/mainwindow.cpp
    src/gui/hostlist.cpp
    src/gui/hostdialog.cpp
    src/gui/terminalview.cpp
    src/gui/shellworker.cpp
    src/gui/panels.cpp
    src/gui/confirmdialog.cpp
)

add_executable(Causeway WIN32
    src/main.cpp
    ${CORE_SOURCES}
    ${SSH_SOURCES}
    ${MCP_SOURCES}
    ${GUI_SOURCES}
    assets/appicon.qrc
    "${CMAKE_BINARY_DIR}/causeway.rc"
)

target_include_directories(Causeway PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)

target_link_libraries(Causeway PRIVATE
    Qt5::Widgets
    Qt5::Network
    Qt5::Concurrent
    libssh2::libssh2
    bcrypt
    crypt32
    dwmapi
    ws2_32
    advapi32
    shell32
    user32
)

set_target_properties(Causeway PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
)

add_executable(Causeway-selftest
    src/selftest_main.cpp
    ${CORE_SOURCES}
    ${SSH_SOURCES}
)

target_include_directories(Causeway-selftest PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)

target_link_libraries(Causeway-selftest PRIVATE
    Qt5::Core
    libssh2::libssh2
    bcrypt
    crypt32
    ws2_32
)

set_target_properties(Causeway-selftest PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
)
