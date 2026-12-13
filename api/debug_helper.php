<?php
// Restricted strictly to authenticated QMO Admin sessions
session_start();
header('Content-Type: application/json');

if (!isset($_SESSION['user_id']) || ($_SESSION['role'] ?? '') !== 'QMO Admin') {
    http_response_code(403);
    echo json_encode(['success' => false, 'message' => 'Unauthorized']);
    exit();
}

echo json_encode(['success' => false, 'message' => 'Debug file logging is disabled']);
