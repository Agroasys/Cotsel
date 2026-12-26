-- SPDX-License-Identifier: Apache-2.0
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.gasless_nonce_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gasless_nonce_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY nonce_reservations_service ON public.gasless_nonce_reservations
    USING (public.current_app_service_name() = 'gateway')
    WITH CHECK (public.current_app_service_name() = 'gateway');

ALTER TABLE public.gasless_nonce_reservation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gasless_nonce_reservation_events FORCE ROW LEVEL SECURITY;
CREATE POLICY nonce_reservation_events_service ON public.gasless_nonce_reservation_events
    USING (public.current_app_service_name() = 'gateway')
    WITH CHECK (public.current_app_service_name() = 'gateway');
