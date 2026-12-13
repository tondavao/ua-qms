<?php
// Legacy route — redirect to the hardened root reset-password page
$query = isset($_GET['token']) && $_GET['token'] !== ''
    ? '?token=' . rawurlencode((string)$_GET['token'])
    : '';
header('Location: ../reset-password.php' . $query);
exit();
