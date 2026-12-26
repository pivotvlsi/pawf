#include <windows.h>
#include <string>

int WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) {
    wchar_t exePath[MAX_PATH];
    GetModuleFileNameW(nullptr, exePath, MAX_PATH);
    std::wstring dir(exePath);
    size_t slash = dir.find_last_of(L"\\/");
    if (slash != std::wstring::npos) {
        dir = dir.substr(0, slash);
    }

    std::wstring electronExe = dir + L"\\node_modules\\electron\\dist\\electron.exe";

    // Build command line: "<electronExe>" "<dir>" [optional file arg]
    std::wstring cmdLine = L"\"" + electronExe + L"\" \"" + dir + L"\"";

    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (argv && argc > 1) {
        for (int i = 1; i < argc; ++i) {
            cmdLine += L" \"";
            cmdLine += argv[i];
            cmdLine += L"\"";
        }
        LocalFree(argv);
    }

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};

    BOOL ok = CreateProcessW(
        electronExe.c_str(),
        &cmdLine[0],
        nullptr,
        nullptr,
        FALSE,
        0,
        nullptr,
        dir.c_str(),
        &si,
        &pi
    );

    if (!ok) {
        MessageBoxW(
            nullptr,
            L"Could not start Electron runtime.\nMake sure 'npm install' was run in the electron/ folder.",
            L"PivotVLSI PAWF Viewer",
            MB_OK | MB_ICONERROR
        );
        return 1;
    }

    CloseHandle(pi.hProcess);
    CloseHandle(pi.hThread);
    return 0;
}
