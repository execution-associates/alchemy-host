#!/usr/bin/env bash
# Inside the sandbox: its sshd (socket-activated on port 22) letting `dev` in with a key
# of its own, so the tests reach this machine as they would any host.
set -euo pipefail
command -v sshd >/dev/null || { sudo -n apt-get update -qq && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server >/dev/null; }
mkdir -p ~/.ssh && chmod 700 ~/.ssh
[ -f ~/.ssh/test_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/test_ed25519
grep -qf ~/.ssh/test_ed25519.pub ~/.ssh/authorized_keys 2>/dev/null || cat ~/.ssh/test_ed25519.pub >>~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
printf 'PasswordAuthentication no\n' | sudo -n tee /etc/ssh/sshd_config.d/test.conf >/dev/null
sudo -n systemctl enable --now ssh.socket >/dev/null 2>&1 || true
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -i ~/.ssh/test_ed25519 dev@127.0.0.1 true
echo "sshd ready on 127.0.0.1:22"
