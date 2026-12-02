#!/bin/sh
# Builds the Zielscheibe as an app bundle in build/ next to this script and prints its path.
# Computer Use in Claude Desktop lists and grants apps by bundle, so a bare binary stays invisible
# to it, even in its full-screen screenshots (measured on 2026-12-02).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
app="$here/build/CoDriver Zielscheibe.app"
mkdir -p "$app/Contents/MacOS"
swiftc -swift-version 5 -O "$here/zielscheibe.swift" -o "$app/Contents/MacOS/zielscheibe.new"
# A rename, not a copy over the old file: a running Zielscheibe keeps its own
mv -f "$app/Contents/MacOS/zielscheibe.new" "$app/Contents/MacOS/zielscheibe"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>de.ibt-freiburg.codriver.zielscheibe</string>
  <key>CFBundleName</key><string>CoDriver Zielscheibe</string>
  <key>CFBundleDisplayName</key><string>CoDriver Zielscheibe</string>
  <key>CFBundleExecutable</key><string>zielscheibe</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
</dict>
</plist>
PLIST
echo "$app"
