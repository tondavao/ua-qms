<?php
session_start();
header('Content-Type: application/json');

if (!isset($_SESSION['user_id'])) {
    http_response_code(401);
    echo json_encode(["success" => false, "error" => "Unauthorized"]);
    exit;
}

$raw = file_get_contents('php://input');
if ($raw && strlen($raw) <= 16384) {
    $data = json_decode($raw, true);
    if (is_array($data)) {
        $clean = function($v, $max = 400) {
            return substr(preg_replace('/[\r\n\t]+/', ' ', (string)($v ?? '')), 0, $max);
        };
        $uid = (int)$_SESSION['user_id'];
        $logFile = __DIR__ . '/../js_errors.log';
        if (file_exists($logFile) && filesize($logFile) > 1048576) {
            @file_put_contents($logFile, '');
        }
        $logMsg = date('Y-m-d H:i:s') . " [uid:$uid] - JS Error: "
            . $clean($data['message'] ?? '', 400)
            . " | Source: " . $clean($data['source'] ?? '', 250)
            . ":" . (int)($data['lineno'] ?? 0) . ":" . (int)($data['colno'] ?? 0)
            . "\nStack: " . $clean($data['stack'] ?? '', 800) . "\n\n";
        @file_put_contents($logFile, $logMsg, FILE_APPEND | LOCK_EX);
    }
}
echo json_encode(["success" => true]);
