/* 跨平台辅助函数：温度传感器回退读取（thermal_zone + hwmon）与 WAN 网口自动识别 */
package probe

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// readTempFromSys 优先读取 thermal_zone 最高温度；若缺失或为 0，回退扫描 hwmon（适配 x86 coretemp/k10temp 等）
func readTempFromSys(hostSys string) float64 {
	if hostSys == "" {
		return 0
	}
	zones, _ := filepath.Glob(filepath.Join(hostSys, "class", "thermal", "thermal_zone*", "temp"))
	var maxTemp float64
	for _, z := range zones {
		if c, ok := readMilliCelsius(z); ok && c > maxTemp {
			maxTemp = c
		}
	}
	if maxTemp > 0 {
		return maxTemp
	}

	// 回退扫描 hwmon，优先 CPU/SoC 温度驱动（coretemp / k10temp / zenpower / cpu_thermal / acpitz）
	hwmons, _ := filepath.Glob(filepath.Join(hostSys, "class", "hwmon", "hwmon*"))
	var preferredMax, fallbackMax float64
	for _, dir := range hwmons {
		nameBytes, _ := os.ReadFile(filepath.Join(dir, "name"))
		driver := strings.ToLower(strings.TrimSpace(string(nameBytes)))
		isPreferred := driver == "coretemp" || driver == "k10temp" || driver == "zenpower" ||
			driver == "cpu_thermal" || driver == "soc_thermal" || driver == "acpitz" || driver == "acpi"
		inputs, _ := filepath.Glob(filepath.Join(dir, "temp*_input"))
		for _, inp := range inputs {
			c, ok := readMilliCelsius(inp)
			if !ok {
				continue
			}
			if c > fallbackMax {
				fallbackMax = c
			}
			if isPreferred && c > preferredMax {
				preferredMax = c
			}
		}
	}
	if preferredMax > 0 {
		return preferredMax
	}
	return fallbackMax
}

func readMilliCelsius(path string) (float64, bool) {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}
	v, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
	if err != nil || v <= 0 {
		return 0, false
	}
	// 过滤异常传感器读数（如 255000 或 -273000）；部分驱动直接返回摄氏度（<200）
	if v > 200 {
		if v >= 150000 {
			return 0, false
		}
		v = v / 1000
	}
	if v <= 0 || v >= 150 {
		return 0, false
	}
	return v, true
}

func isVirtualTrafficIface(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" || lower == "lo" || lower == "meta" {
		return true
	}
	prefixes := []string{
		"br-", "docker", "veth", "tun", "tap", "utun", "wg",
		"clash", "mihomo", "ifb", "gre", "sit", "ip6tnl", "virbr", "tailscale",
	}
	for _, p := range prefixes {
		if strings.HasPrefix(lower, p) {
			return true
		}
	}
	return false
}

// pickAutoTrafficIface 在 traffic_iface=auto/空 时按 ubus WAN l3_device → pppoe → wan → 首个物理网口 顺序选择
func pickAutoTrafficIface(stats map[string]uint64, ubusL3Dev, ubusDev string) string {
	if len(stats) == 0 {
		return ""
	}
	if d := strings.TrimSpace(ubusL3Dev); d != "" {
		if _, ok := stats[d]; ok {
			return d
		}
	}
	if d := strings.TrimSpace(ubusDev); d != "" {
		if _, ok := stats[d]; ok {
			return d
		}
	}
	if _, ok := stats["pppoe-wan"]; ok {
		return "pppoe-wan"
	}
	names := make([]string, 0, len(stats))
	for n := range stats {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if strings.HasPrefix(strings.ToLower(n), "pppoe-") {
			return n
		}
	}
	if _, ok := stats["wan"]; ok {
		return "wan"
	}
	var firstPhysical string
	for _, n := range names {
		if isVirtualTrafficIface(n) {
			continue
		}
		if firstPhysical == "" {
			firstPhysical = n
		}
		if stats[n] > 0 {
			return n
		}
	}
	if firstPhysical != "" {
		return firstPhysical
	}
	for _, n := range names {
		if n != "lo" {
			return n
		}
	}
	return names[0]
}
