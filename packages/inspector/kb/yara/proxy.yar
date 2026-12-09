// Proxy cores: several proxy protocol names in one executable.

rule nb_proxy_protocols
{
    meta:
        description = "proxy core: vmess, vless, trojan, shadowsocks protocol names, each many times"
        // A proxy core names its protocols hundreds of times (config keys, packages, errors);
        // ordinary programs hit a name once or twice by accident (k9s: "%vmessage"), so each
        // counts only from 10 occurrences, case-sensitive.
    strings:
        $v1 = "vmess" ascii
        $v2 = "vless" ascii
        $v3 = "trojan" ascii
        $v4 = "shadowsocks" ascii
        $v5 = "xtls-rprx-vision" ascii
    condition:
        uint32(0) == 0x464c457f and (for 3 of ($v1, $v2, $v3, $v4) : (# >= 10) or $v5)
}
