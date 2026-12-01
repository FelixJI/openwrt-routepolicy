// SPDX-License-Identifier: MIT
/* Target-side fault injection. Link only the test binary with
 * -Wl,--wrap=timer_settime to stop it immediately after arming the real
 * kernel timer and before sending any netlink request. */
#include <signal.h>
#include <time.h>

int __real_timer_settime(timer_t, int, const struct itimerspec *, struct itimerspec *);

int __wrap_timer_settime(timer_t timer, int flags, const struct itimerspec *limit, struct itimerspec *old)
{
	int result = __real_timer_settime(timer, flags, limit, old);
	if (!result)
		raise(SIGSTOP);
	return result;
}
