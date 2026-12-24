/* 纯 Go 生成/读取 NAS SSH Ed25519 密钥对（OpenSSH 格式，与 x/crypto/ssh.ParsePrivateKey 100% 兼容，不依赖外部 ssh-keygen/dropbearconvert） */
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/ssh"
)

const sshKeyComment = "nav-collector@openwrt"

// ensureSSHKey 若私钥已存在则校验并返回其公钥；不存在则原子生成 OpenSSH 格式 Ed25519 密钥对与 .pub 文件。
func ensureSSHKey(keyPath string) (pubLine string, created bool, err error) {
	keyPath = strings.TrimSpace(keyPath)
	if keyPath == "" {
		return "", false, fmt.Errorf("私钥路径为空")
	}

	if st, statErr := os.Stat(keyPath); statErr == nil {
		if st.IsDir() {
			return "", false, fmt.Errorf("私钥路径不能是目录: %s", keyPath)
		}
		raw, rerr := os.ReadFile(keyPath)
		if rerr != nil {
			return "", false, fmt.Errorf("读取已有私钥失败: %w", rerr)
		}
		signer, perr := ssh.ParsePrivateKey(raw)
		if perr != nil {
			return "", false, fmt.Errorf("已有私钥格式不被 OpenSSH 解析器支持（若由旧版 dropbearkey 生成，请删除 %s 后重新生成）: %w", keyPath, perr)
		}
		_ = os.Chmod(keyPath, 0o600)
		pubLine = formatAuthorizedKey(signer.PublicKey())
		pubPath := keyPath + ".pub"
		if _, pstatErr := os.Stat(pubPath); os.IsNotExist(pstatErr) {
			_ = os.WriteFile(pubPath, []byte(pubLine+"\n"), 0o644)
		}
		return pubLine, false, nil
	}

	if err := os.MkdirAll(filepath.Dir(keyPath), 0o700); err != nil {
		return "", false, fmt.Errorf("创建密钥目录失败: %w", err)
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", false, fmt.Errorf("生成 Ed25519 密钥失败: %w", err)
	}
	pemBlock, err := ssh.MarshalPrivateKey(priv, sshKeyComment)
	if err != nil {
		return "", false, fmt.Errorf("编码 OpenSSH 私钥失败: %w", err)
	}
	privBytes := pem.EncodeToMemory(pemBlock)

	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		return "", false, fmt.Errorf("构造 SSH 公钥失败: %w", err)
	}
	pubLine = formatAuthorizedKey(sshPub)

	tmpPriv := keyPath + ".tmp"
	if err := os.WriteFile(tmpPriv, privBytes, 0o600); err != nil {
		return "", false, fmt.Errorf("写入私钥失败: %w", err)
	}
	_ = os.Chmod(tmpPriv, 0o600)
	if err := os.Rename(tmpPriv, keyPath); err != nil {
		_ = os.Remove(tmpPriv)
		return "", false, fmt.Errorf("保存私钥失败: %w", err)
	}

	tmpPub := keyPath + ".pub.tmp"
	if err := os.WriteFile(tmpPub, []byte(pubLine+"\n"), 0o644); err == nil {
		_ = os.Rename(tmpPub, keyPath+".pub")
	}
	return pubLine, true, nil
}

func formatAuthorizedKey(pub ssh.PublicKey) string {
	return strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub))) + " " + sshKeyComment
}
