#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <wrl.h>
#include <WebView2.h>

#include <optional>
#include <string>
#include <string_view>
#include <utility>

#include "resources.h"

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

namespace {
constexpr wchar_t WindowClass[] = L"BiliFollowCleanerDesktop";
constexpr wchar_t WindowTitle[] = L"B 站关注清理助手";
constexpr wchar_t AppOrigin[] = L"https://app.bili-follow-cleaner.invalid/";
constexpr wchar_t DashboardUrl[] = L"https://app.bili-follow-cleaner.invalid/dashboard.html";
// Use a small document from the real Bilibili origin for authenticated fetches.
constexpr wchar_t WorkerUrl[] = L"https://www.bilibili.com/robots.txt";
constexpr UINT StartupError = WM_APP + 1;
constexpr int ReturnButton = 1001;

struct Resource {
    const void* data;
    DWORD size;
};

Resource FindAsset(int id) {
    HMODULE self = GetModuleHandleW(nullptr);
    HRSRC resource = FindResourceW(self, MAKEINTRESOURCEW(id), RT_RCDATA);
    if (!resource) return {};
    return {LockResource(LoadResource(self, resource)), SizeofResource(self, resource)};
}

std::wstring ReadScript() {
    const Resource script = FindAsset(ID_REQUEST_SCRIPT);
    if (!script.data || !script.size) return {};
    const char* utf8 = static_cast<const char*>(script.data);
    const int bytes = static_cast<int>(script.size);
    const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, bytes, nullptr, 0);
    std::wstring wide(length, L'\0');
    if (length) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, bytes, wide.data(), length);
    return wide;
}

template<typename Getter>
std::wstring ReadText(Getter getter) {
    LPWSTR raw = nullptr;
    getter(&raw);
    std::wstring value = raw ? raw : L"";
    CoTaskMemFree(raw);
    return value;
}

std::wstring JsonString(std::wstring_view value) {
    std::wstring result(1, L'"');
    constexpr wchar_t hex[] = L"0123456789abcdef";
    for (const wchar_t ch : value) {
        if (ch == L'"' || ch == L'\\') {
            result += L'\\';
            result += ch;
        } else if (ch < 32 || ch == 0x2028 || ch == 0x2029) {
            result += L"\\u";
            for (int shift = 12; shift >= 0; shift -= 4) result += hex[(ch >> shift) & 15];
        } else {
            result += ch;
        }
    }
    result += L'"';
    return result;
}

bool IsBiliPage(std::wstring_view url) {
    constexpr std::wstring_view origins[] = {
        L"https://www.bilibili.com/", L"https://space.bilibili.com/",
        L"https://passport.bilibili.com/", L"https://account.bilibili.com/"
    };
    for (auto origin : origins) {
        if (url.starts_with(origin)) return true;
    }
    return false;
}

enum class Panel { Dashboard, Worker, Website };

struct WebView {
    ComPtr<ICoreWebView2Controller> controller;
    ComPtr<ICoreWebView2> page;

    void Close() {
        if (controller) controller->Close();
        page.Reset();
        controller.Reset();
    }
};

struct PageRequest {
    std::wstring id;
    std::wstring arguments;
    ULONGLONG queuedAt;
};

class App {
public:
    HWND window = nullptr;

    void Start() {
        requestScript_ = ReadScript();
        auto local = ReadText([](LPWSTR* path) {
            return SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, nullptr, path);
        });
        if (local.empty() || requestScript_.empty()) {
            PostMessageW(window, StartupError, FALSE, 0);
            return;
        }
        local += L"\\BiliFollowCleaner";
        if (!CreateDirectoryW(local.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) {
            PostMessageW(window, StartupError, FALSE, 0);
            return;
        }
        const std::wstring profile = local + L"\\WebView2";
        const auto hr = CreateCoreWebView2EnvironmentWithOptions(nullptr, profile.c_str(), nullptr,
            Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
                [this](HRESULT result, ICoreWebView2Environment* environment) -> HRESULT {
                    if (!window) return S_OK;
                    if (FAILED(result) || !environment) {
                        PostMessageW(window, StartupError, result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND), result);
                    } else {
                        environment_ = environment;
                        loadingWorker_ = true;
                        CreateWebView(Panel::Dashboard);
                        CreateWebView(Panel::Worker);
                    }
                    return S_OK;
                }).Get());
        if (FAILED(hr)) {
            PostMessageW(window, StartupError, hr == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND), hr);
        }
    }

    void Close() {
        site_.Close();
        worker_.Close();
        dashboard_.Close();
        environment_.Reset();
        if (toolbarFont_) DeleteObject(toolbarFont_);
    }

    void Layout() {
        if (!window) return;
        RECT bounds{};
        GetClientRect(window, &bounds);
        if (dashboard_.controller) {
            dashboard_.controller->put_Bounds(bounds);
            dashboard_.controller->put_IsVisible(!showingSite_);
        }
        if (worker_.controller) {
            // A hidden worker connects in the same WebView2 profile as the login page.
            worker_.controller->put_Bounds({0, 0, 1, 1});
        }
        if (showingSite_) {
            const int margin = Scale(8);
            const int buttonWidth = Scale(172);
            const int controlHeight = Scale(30);
            const int addressLeft = 2 * margin + buttonWidth;
            MoveWindow(back_, margin, margin, buttonWidth, controlHeight, TRUE);
            MoveWindow(address_, addressLeft, margin, bounds.right - addressLeft - margin, controlHeight, TRUE);
            if (site_.controller) {
                bounds.top = controlHeight + 2 * margin;
                site_.controller->put_Bounds(bounds);
                site_.controller->put_IsVisible(TRUE);
            }
        }
    }

    int Scale(int px) const {
        return MulDiv(px, GetDpiForWindow(window), 96);
    }

    void UpdateToolbarFont() {
        HFONT font = CreateFontW(-Scale(14), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, DEFAULT_QUALITY,
            DEFAULT_PITCH, L"Microsoft YaHei UI");
        if (!font) return;
        SendMessageW(back_, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
        SendMessageW(address_, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
        if (toolbarFont_) DeleteObject(toolbarFont_);
        toolbarFont_ = font;
    }

    void CreateToolbar() {
        back_ = CreateWindowExW(0, L"BUTTON", L"返回助手并检查登录", WS_CHILD | WS_TABSTOP,
            0, 0, 0, 0, window, reinterpret_cast<HMENU>(static_cast<INT_PTR>(ReturnButton)), nullptr, nullptr);
        address_ = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", L"", WS_CHILD | WS_TABSTOP | ES_AUTOHSCROLL | ES_READONLY,
            0, 0, 0, 0, window, nullptr, nullptr, nullptr);
        UpdateToolbarFont();
    }

    void ReturnToDashboard() {
        showingSite_ = false;
        site_.Close();
        ShowWindow(back_, SW_HIDE);
        ShowWindow(address_, SW_HIDE);
        Layout();
        if (dashboard_.controller) dashboard_.controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        PostToApp(L"{\"type\":\"returned\"}");
    }

private:
    HWND back_ = nullptr;
    HWND address_ = nullptr;
    HFONT toolbarFont_ = nullptr;
    ComPtr<ICoreWebView2Environment> environment_;
    WebView dashboard_;
    WebView worker_;
    WebView site_;
    std::wstring requestScript_;
    std::wstring siteUrl_;
    bool showingSite_ = false;
    bool creatingSite_ = false;
    bool loadingWorker_ = false;
    bool workerReady_ = false;
    std::optional<PageRequest> queued_;

    void CreateWebView(Panel panel) {
        const auto hr = environment_->CreateCoreWebView2Controller(window,
            Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                [this, panel](HRESULT result, ICoreWebView2Controller* controller) -> HRESULT {
                    if (!window) return S_OK;
                    if (panel == Panel::Website) {
                        creatingSite_ = false;
                        if (!showingSite_) {
                            if (controller) controller->Close();
                            return S_OK;
                        }
                    }
                    if (FAILED(result) || !controller) {
                        ViewFailed(panel, result);
                        return S_OK;
                    }
                    BindView(panel, controller);
                    return S_OK;
                }).Get());
        if (FAILED(hr)) ViewFailed(panel, hr);
    }

    void ViewFailed(Panel panel, HRESULT result) {
        if (panel == Panel::Dashboard) {
            PostMessageW(window, StartupError, FALSE, result);
        } else if (panel == Panel::Website) {
            creatingSite_ = false;
            SetWindowTextW(address_, L"无法打开 B 站网页，请返回助手后重试。");
        } else {
            FinishWorkerNavigation(false);
        }
    }

    void BindView(Panel panel, ICoreWebView2Controller* controller) {
        WebView& view = panel == Panel::Dashboard ? dashboard_ : panel == Panel::Worker ? worker_ : site_;
        view.controller = controller;
        HRESULT hr = controller->get_CoreWebView2(&view.page);
        if (FAILED(hr)) {
            view.Close();
            ViewFailed(panel, hr);
            return;
        }
        ComPtr<ICoreWebView2Settings> settings;
        view.page->get_Settings(&settings);
        settings->put_AreHostObjectsAllowed(FALSE);
        settings->put_AreDevToolsEnabled(FALSE);
        settings->put_IsStatusBarEnabled(FALSE);
        settings->put_AreDefaultContextMenusEnabled(panel == Panel::Website);
        settings->put_IsWebMessageEnabled(panel == Panel::Dashboard);
        RestrictNavigation(view.page.Get(), panel);
        if (panel == Panel::Dashboard) {
            BindDashboard();
        } else if (panel == Panel::Worker) {
            worker_.controller->put_IsVisible(FALSE);
            BindWorker();
        } else {
            BindSite();
        }
        Layout();
    }

    void RestrictNavigation(ICoreWebView2* web, Panel panel) {
        EventRegistrationToken token{};
        web->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
            [panel](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                const auto url = ReadText([args](LPWSTR* text) { return args->get_Uri(text); });
                const bool allowed = panel == Panel::Dashboard ? url == DashboardUrl
                    : panel == Panel::Worker ? url == WorkerUrl : IsBiliPage(url);
                if (!allowed) args->put_Cancel(TRUE);
                return S_OK;
            }).Get(), &token);
        web->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
            [this, panel](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
                args->put_Handled(TRUE);
                if (panel != Panel::Worker) {
                    OpenSite(ReadText([args](LPWSTR* text) { return args->get_Uri(text); }));
                }
                return S_OK;
            }).Get(), &token);
        web->add_PermissionRequested(Callback<ICoreWebView2PermissionRequestedEventHandler>(
            [](ICoreWebView2*, ICoreWebView2PermissionRequestedEventArgs* args) -> HRESULT {
                return args->put_State(COREWEBVIEW2_PERMISSION_STATE_DENY);
            }).Get(), &token);
    }

    HRESULT ServeAsset(ICoreWebView2WebResourceRequestedEventArgs* args) {
        struct Asset {
            std::wstring_view path;
            int id;
            const wchar_t* contentType;
        };
        static constexpr Asset assets[] = {
            {L"dashboard.html", ID_DASHBOARD_HTML, L"text/html; charset=utf-8"},
            {L"dashboard.css", ID_DASHBOARD_CSS, L"text/css; charset=utf-8"},
            {L"dashboard.mjs", ID_DASHBOARD_JS, L"text/javascript; charset=utf-8"},
            {L"bilibili.mjs", ID_BILIBILI_JS, L"text/javascript; charset=utf-8"},
            {L"desktop.mjs", ID_DESKTOP_JS, L"text/javascript; charset=utf-8"},
            {L"scan.mjs", ID_SCAN_JS, L"text/javascript; charset=utf-8"},
            {L"recovery.mjs", ID_RECOVERY_JS, L"text/javascript; charset=utf-8"},
            {L"wbi.mjs", ID_WBI_JS, L"text/javascript; charset=utf-8"},
            {L"icons/icon32.png", ID_ICON_32, L"image/png"},
            {L"icons/icon48.png", ID_ICON_48, L"image/png"}
        };
        ComPtr<ICoreWebView2WebResourceRequest> request;
        args->get_Request(&request);
        const auto url = ReadText([&request](LPWSTR* text) { return request->get_Uri(text); });
        ComPtr<IStream> body;
        std::wstring headers;
        if (std::wstring_view path(url); path.starts_with(AppOrigin)) {
            path.remove_prefix(std::wstring_view(AppOrigin).size());
            for (const auto& asset : assets) {
                if (asset.path != path) continue;
                const auto content = FindAsset(asset.id);
                if (content.data) {
                    body.Attach(SHCreateMemStream(static_cast<const BYTE*>(content.data), content.size));
                    headers = std::wstring(L"Content-Type: ") + asset.contentType + L"\r\n"
                        L"Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; "
                        L"img-src 'self'; base-uri 'none'; frame-ancestors 'none'\r\n"
                        L"X-Content-Type-Options: nosniff\r\n";
                }
                break;
            }
        }
        ComPtr<ICoreWebView2WebResourceResponse> response;
        const auto hr = environment_->CreateWebResourceResponse(body.Get(), body ? 200 : 404,
            body ? L"OK" : L"Not Found", headers.c_str(), &response);
        return SUCCEEDED(hr) ? args->put_Response(response.Get()) : hr;
    }

    void BindDashboard() {
        auto* web = dashboard_.page.Get();
        ComPtr<ICoreWebView2_22> current;
        if (SUCCEEDED(dashboard_.page.As(&current))) {
            current->AddWebResourceRequestedFilterWithRequestSourceKinds(L"*",
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL);
        } else {
            web->AddWebResourceRequestedFilter(L"*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL);
        }
        EventRegistrationToken token{};
        web->add_WebResourceRequested(Callback<ICoreWebView2WebResourceRequestedEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2WebResourceRequestedEventArgs* args) -> HRESULT {
                return ServeAsset(args);
            }).Get(), &token);
        web->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                if (ReadText([args](LPWSTR* text) { return args->get_Source(text); }) == DashboardUrl) {
                    ReceiveAppMessage(ReadText([args](LPWSTR* text) { return args->TryGetWebMessageAsString(text); }));
                }
                return S_OK;
            }).Get(), &token);
        web->Navigate(DashboardUrl);
    }

    void BindWorker() {
        EventRegistrationToken token{};
        worker_.page->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
                BOOL success = FALSE;
                args->get_IsSuccess(&success);
                FinishWorkerNavigation(success != FALSE);
                return S_OK;
            }).Get(), &token);
        NavigateWorker();
    }

    void NavigateWorker() {
        loadingWorker_ = true;
        if (FAILED(worker_.page->Navigate(WorkerUrl))) FinishWorkerNavigation(false);
    }

    void FinishWorkerNavigation(bool success) {
        loadingWorker_ = false;
        workerReady_ = success;
        if (!queued_) return;
        auto request = std::move(*queued_);
        queued_.reset();
        if (success && GetTickCount64() - request.queuedAt < 8000) {
            EvaluateRequest(request);
        } else {
            ReplyNetworkError(request.id);
        }
    }

    void OpenSite(const std::wstring& uri) {
        if (!window || !IsBiliPage(uri)) return;
        siteUrl_ = uri;
        showingSite_ = true;
        SetWindowTextW(address_, L"正在打开 B 站网页…");
        ShowWindow(back_, SW_SHOW);
        ShowWindow(address_, SW_SHOW);
        Layout();
        if (site_.page) {
            site_.page->Navigate(siteUrl_.c_str());
        } else if (!creatingSite_) {
            creatingSite_ = true;
            CreateWebView(Panel::Website);
        }
    }

    void BindSite() {
        EventRegistrationToken token{};
        site_.page->add_SourceChanged(Callback<ICoreWebView2SourceChangedEventHandler>(
            [this](ICoreWebView2* page, ICoreWebView2SourceChangedEventArgs*) -> HRESULT {
                auto url = ReadText([page](LPWSTR* text) { return page->get_Source(text); });
                url = url.substr(0, url.find_first_of(L"?#"));
                if (IsBiliPage(url)) SetWindowTextW(address_, url.c_str());
                return S_OK;
            }).Get(), &token);
        site_.page->Navigate(siteUrl_.c_str());
    }

    void ReceiveAppMessage(const std::wstring& message) {
        const size_t separator = message.find(L'\n');
        if (separator == std::wstring::npos || message.size() > 8192) return;
        const auto command = message.substr(0, separator);
        const auto arguments = message.substr(separator + 1);
        if (command == L"open") {
            OpenSite(arguments);
            return;
        }
        if (command.empty() || command.size() > 12 || command.find_first_not_of(L"0123456789") != std::wstring::npos) return;
        PageRequest request{command, arguments, GetTickCount64()};
        if (workerReady_) {
            EvaluateRequest(request);
        } else if (queued_ || (!worker_.page && !loadingWorker_)) {
            ReplyNetworkError(command);
        } else {
            queued_ = std::move(request);
            if (!loadingWorker_) NavigateWorker();
        }
    }

    void EvaluateRequest(const PageRequest& request) {
        const auto expression = L"(" + requestScript_ + L")(...JSON.parse(" + JsonString(request.arguments) + L"))";
        const auto parameters = L"{\"awaitPromise\":true,\"returnByValue\":true,\"expression\":" + JsonString(expression) + L"}";
        const auto hr = worker_.page->CallDevToolsProtocolMethod(L"Runtime.evaluate", parameters.c_str(),
            Callback<ICoreWebView2CallDevToolsProtocolMethodCompletedHandler>(
                [this, id = request.id](HRESULT status, LPCWSTR result) -> HRESULT {
                    if (FAILED(status) || !result || !*result) {
                        ReplyNetworkError(id);
                    } else {
                        PostToApp(L"{\"id\":" + id + L",\"evaluation\":" + result + L"}");
                    }
                    return S_OK;
                }).Get());
        if (FAILED(hr)) ReplyNetworkError(request.id);
    }

    void ReplyNetworkError(const std::wstring& id) {
        PostToApp(L"{\"id\":" + id + L",\"reply\":{\"problem\":\"network\"}}");
    }

    void PostToApp(const std::wstring& json) {
        if (window && dashboard_.page) dashboard_.page->PostWebMessageAsJson(json.c_str());
    }
};

LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    App* app = reinterpret_cast<App*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (message == WM_NCCREATE) {
        const auto* creation = reinterpret_cast<CREATESTRUCTW*>(lParam);
        app = static_cast<App*>(creation->lpCreateParams);
        app->window = window;
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(app));
    }
    if (!app) return DefWindowProcW(window, message, wParam, lParam);
    switch (message) {
        case WM_CREATE:
            app->CreateToolbar();
            return 0;
        case WM_SIZE:
            app->Layout();
            return 0;
        case WM_GETMINMAXINFO: {
            auto* info = reinterpret_cast<MINMAXINFO*>(lParam);
            info->ptMinTrackSize = {app->Scale(470), app->Scale(400)};
            return 0;
        }
        case WM_DPICHANGED: {
            const auto* bounds = reinterpret_cast<RECT*>(lParam);
            app->UpdateToolbarFont();
            SetWindowPos(window, nullptr, bounds->left, bounds->top,
                bounds->right - bounds->left, bounds->bottom - bounds->top, SWP_NOZORDER | SWP_NOACTIVATE);
            return 0;
        }
        case WM_COMMAND:
            if (LOWORD(wParam) == ReturnButton && HIWORD(wParam) == BN_CLICKED) {
                app->ReturnToDashboard();
                return 0;
            }
            break;
        case StartupError:
            if (wParam) {
                if (MessageBoxW(window, L"这台电脑需要 Microsoft Edge WebView2 运行时。打开微软安装页？",
                        WindowTitle, MB_YESNO | MB_ICONINFORMATION) == IDYES) {
                    ShellExecuteW(window, L"open", L"https://developer.microsoft.com/microsoft-edge/webview2/#download-section",
                        nullptr, nullptr, SW_SHOWNORMAL);
                }
            } else {
                wchar_t error[180];
                swprintf_s(error, L"无法启动助手。请确认本机应用数据目录可写，并安装了最新的 WebView2 运行时。\n\n错误代码：0x%08lX",
                    static_cast<unsigned long>(lParam));
                MessageBoxW(window, error, WindowTitle, MB_OK | MB_ICONERROR);
            }
            DestroyWindow(window);
            return 0;
        case WM_DESTROY:
            app->window = nullptr;
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(window, message, wParam, lParam);
}
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int show) {
    HANDLE singleInstance = CreateMutexW(nullptr, FALSE, L"Local\\BiliFollowCleaner.Dashboard");
    if (singleInstance && GetLastError() == ERROR_ALREADY_EXISTS) {
        if (HWND first = FindWindowW(WindowClass, nullptr)) {
            if (IsIconic(first)) ShowWindow(first, SW_RESTORE);
            SetForegroundWindow(first);
        }
        CloseHandle(singleInstance);
        return 0;
    }
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        if (singleInstance) CloseHandle(singleInstance);
        return 1;
    }
    App app;
    WNDCLASSEXW windowClass{sizeof(WNDCLASSEXW)};
    windowClass.lpfnWndProc = WindowProc;
    windowClass.hInstance = instance;
    windowClass.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(ID_APP_ICON));
    windowClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    windowClass.hbrBackground = GetSysColorBrush(COLOR_WINDOW);
    windowClass.lpszClassName = WindowClass;
    RegisterClassExW(&windowClass);
    const int dpi = GetDpiForSystem();
    RECT area{};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &area, 0);
    const int width = min(MulDiv(1120, dpi, 96), area.right - area.left);
    const int height = min(MulDiv(790, dpi, 96), area.bottom - area.top);
    HWND window = CreateWindowExW(0, WindowClass, WindowTitle, WS_OVERLAPPEDWINDOW,
        (area.left + area.right - width) / 2, (area.top + area.bottom - height) / 2,
        width, height, nullptr, nullptr, instance, &app);
    if (window) {
        ShowWindow(window, show);
        app.Start();
        MSG message{};
        while (GetMessageW(&message, nullptr, 0, 0) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    app.Close();
    CoUninitialize();
    if (singleInstance) CloseHandle(singleInstance);
    return window ? 0 : 1;
}
