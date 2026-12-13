<?php
// Legacy route — redirect to the hardened root forgot-password / reset-password page
if (isset($_GET['token']) && $_GET['token'] !== '') {
    header('Location: ../reset-password.php?token=' . rawurlencode((string)$_GET['token']));
} else {
    header('Location: ../forgot-password.php');
}
exit();
