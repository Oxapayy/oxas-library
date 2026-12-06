package app.oxas.tv

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress

/** Address rules shared by provider requests ([NativeBridge]) and the native player ([PlayerActivity]). */
internal object NetworkPolicy {
    /** Cloud metadata services answer here; no source ever needs it. */
    fun isMetadataService(address: InetAddress) = address.hostAddress == "169.254.169.254"

    /** False for loopback, private, link-local, carrier-grade NAT, benchmark and multicast ranges. */
    fun isPublic(address: InetAddress): Boolean {
        if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
            address.isSiteLocalAddress || address.isMulticastAddress) return false
        val b = address.address
        if (address is Inet4Address) {
            val first = b[0].toInt() and 0xff
            val second = b[1].toInt() and 0xff
            if (first == 0 || first >= 224 || (first == 100 && second in 64..127) || (first == 198 && second in 18..19)) return false
        }
        if (address is Inet6Address && ((b[0].toInt() and 0xfe) == 0xfc)) return false   // unique local fc00::/7
        return true
    }
}
