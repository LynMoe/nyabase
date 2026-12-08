// Proxy cores: several proxy protocol names in one executable.

rule nb_proxy_protocols
{
    meta:
        description = "proxy core: vmess, vless, trojan, shadowsocks protocol names together"
    strings:
        $v1 = "vmess" ascii nocase
        $v2 = "vless" ascii nocase
        $v3 = "trojan" ascii nocase
        $v4 = "shadowsocks" ascii nocase
        $v5 = "xtls-rprx-vision" ascii
    condition:
        uint32(0) == 0x464c457f and (3 of ($v1, $v2, $v3, $v4) or $v5)
}
