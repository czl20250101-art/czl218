Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "C:\Users\admin\.gemini\antigravity\scratch\sol-screener-v2"
WshShell.Run """C:\Program Files\nodejs\node.exe"" server.mjs", 0, False
