// Reverse tunnels: frp.

rule nb_frp
{
    meta:
        description = "frp client/server (fatedier/frp)"
    strings:
        $p1 = "github.com/fatedier/frp" ascii
        $p2 = "frpc" ascii
        $p3 = "frps" ascii
        $p4 = "proxy_protocol_version" ascii
        $p5 = "vhostHTTPPort" ascii
    condition:
        uint32(0) == 0x464c457f and ($p1 or 3 of ($p2, $p3, $p4, $p5))
}
