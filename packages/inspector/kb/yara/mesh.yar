// Mesh VPN: Tailscale with DERP relay support.

rule nb_tailscale_derp
{
    meta:
        description = "Tailscale client with DERP relay support"
    strings:
        $t1 = "tailscale.com" ascii
        $t2 = "derphttp" ascii
        $t3 = "controlplane.tailscale.com" ascii
        $t4 = "DERP" ascii
    condition:
        uint32(0) == 0x464c457f and $t1 and ($t2 or $t3 or $t4)
}
