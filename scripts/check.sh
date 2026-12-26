#!/bin/sh
# Kiểm tra gộp: chạy toàn bộ test, chỉ in phần lỗi và dòng tổng.
cd "$(dirname "$0")/.." || exit 1
out=$(node --test --test-concurrency=1 2>&1); code=$?
printf '%s\n' "$out" | grep -E '^not ok|^# (tests|pass|fail|skipped)' 
[ $code -ne 0 ] && printf '%s\n' "$out" | grep -A20 '^not ok' | head -80
exit $code
