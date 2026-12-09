// Mining software: stratum pool protocol and XMRig-specific strings.
// Compiled by the nyabase-analyzer image; rule names are referenced by kb/signatures/mining*.yaml.

rule nb_miner_stratum
{
    meta:
        description = "stratum mining pool protocol strings"
    strings:
        $s1 = "stratum+tcp://" ascii
        $s2 = "stratum+ssl://" ascii
        $s3 = "mining.subscribe" ascii
        $s4 = "mining.authorize" ascii
        $s5 = "mining.submit" ascii
    condition:
        uint32(0) == 0x464c457f and 2 of them
}

rule nb_xmrig
{
    meta:
        description = "XMRig / RandomX miner strings"
    strings:
        $x1 = "donate-level" ascii
        $x2 = "randomx" ascii nocase
        $x3 = "cryptonight" ascii nocase
        $x4 = "xmrig" ascii nocase
    condition:
        uint32(0) == 0x464c457f and ($x1 or ($x4 and ($x2 or $x3)))
}
