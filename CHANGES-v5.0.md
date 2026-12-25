# v5.0 (WIP, chưa phát hành) — điều phối graph nhiều agent

Mới: chế độ `/graph`, sổ sự kiện bền, phê duyệt theo digest, node gate, gói domain, phán quyết theo bằng chứng, `GET /api/runs/:id/evidence`. Xem `docs/ORCHESTRATION.md`. Các chế độ cũ giữ nguyên luồng.

Sửa lỗi có từ trước: `snapshotTree` và `getWorkDiff` chép index của git nhưng làm mất mtime, nên file sửa trong cùng giây với lúc checkout mà không đổi kích thước bị coi là không đổi. Ảnh hưởng: diff cho reviewer, điểm khôi phục, phát hiện "Fixer không sửa gì".
