#include "flutter_window.h"

#include <flutter/method_result_functions.h>
#include <flutter/standard_method_codec.h>
#include <flutter_windows.h>

#include <optional>

#include "flutter/generated_plugin_registrant.h"

namespace {
// Posted to the window once the app has answered "closing": really close now.
constexpr UINT kCloseNowMessage = WM_APP + 0x56;
// The window always closes, even if the app never answers.
constexpr UINT_PTR kCloseTimerId = 0x5641;
constexpr UINT kCloseTimeoutMs = 8000;
}  // namespace

FlutterWindow::FlutterWindow(const flutter::DartProject& project)
    : project_(project) {}

FlutterWindow::~FlutterWindow() {}

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) {
    return false;
  }

  RECT frame = GetClientArea();

  // The size here must match the window dimensions to avoid unnecessary surface
  // creation / destruction in the startup path.
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(
      frame.right - frame.left, frame.bottom - frame.top, project_);
  // Ensure that basic setup of the controller was successful.
  if (!flutter_controller_->engine() || !flutter_controller_->view()) {
    return false;
  }
  RegisterPlugins(flutter_controller_->engine());
  window_channel_ =
      std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
          flutter_controller_->engine()->messenger(), "valunivo/window",
          &flutter::StandardMethodCodec::GetInstance());
  SetChildContent(flutter_controller_->view()->GetNativeWindow());

  flutter_controller_->engine()->SetNextFrameCallback([&]() {
    this->Show();
  });

  // Flutter can complete the first frame before the "show window" callback is
  // registered. The following call ensures a frame is pending to ensure the
  // window is shown. It is a no-op if the first frame hasn't completed yet.
  flutter_controller_->ForceRedraw();

  return true;
}

void FlutterWindow::OnDestroy() {
  window_channel_ = nullptr;
  if (flutter_controller_) {
    flutter_controller_ = nullptr;
  }

  Win32Window::OnDestroy();
}

LRESULT
FlutterWindow::MessageHandler(HWND hwnd, UINT const message,
                              WPARAM const wparam,
                              LPARAM const lparam) noexcept {
  // Give Flutter, including plugins, an opportunity to handle window messages.
  if (flutter_controller_) {
    std::optional<LRESULT> result =
        flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam,
                                                      lparam);
    if (result) {
      return *result;
    }
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
    case WM_CLOSE: {
      if (closing_) {
        return 0;
      }
      if (!window_channel_) {
        break;
      }
      closing_ = true;
      ::SetTimer(hwnd, kCloseTimerId, kCloseTimeoutMs, nullptr);
      // Posted, not closed here: the answer arrives inside the engine, which closing destroys.
      auto close_now = [hwnd]() { ::PostMessage(hwnd, kCloseNowMessage, 0, 0); };
      window_channel_->InvokeMethod(
          "closing", nullptr,
          std::make_unique<
              flutter::MethodResultFunctions<flutter::EncodableValue>>(
              [close_now](const flutter::EncodableValue*) { close_now(); },
              [close_now](const std::string&, const std::string&,
                          const flutter::EncodableValue*) { close_now(); },
              [close_now]() { close_now(); }));
      return 0;
    }
    case WM_TIMER:
      if (wparam != kCloseTimerId) {
        break;
      }
      [[fallthrough]];
    case kCloseNowMessage:
      if (closing_) {
        ::KillTimer(hwnd, kCloseTimerId);
        ::DestroyWindow(hwnd);
      }
      return 0;
    case WM_GETMINMAXINFO: {
      // Smallest window that still shows every page properly (phone layout below 1100 px).
      const UINT dpi = FlutterDesktopGetDpiForHWND(hwnd);
      auto* info = reinterpret_cast<MINMAXINFO*>(lparam);
      info->ptMinTrackSize.x = MulDiv(420, dpi, 96);
      info->ptMinTrackSize.y = MulDiv(640, dpi, 96);
      return 0;
    }
  }

  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}
