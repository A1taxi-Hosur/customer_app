const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

interface FareCalculationRequest {
  pickup_latitude: number;
  pickup_longitude: number;
  destination_latitude: number;
  destination_longitude: number;
  vehicle_type: string;
  booking_type?: string;
  distance_km?: number;
  duration_minutes?: number;
}

interface FareConfig {
  vehicle_type: string;
  base_fare: number;
  per_km_rate: number;
  per_minute_rate: number;
  minimum_fare: number;
  surge_multiplier: number;
  platform_fee_percent: number;
}

interface Zone {
  id: string;
  name: string;
  center_latitude: number;
  center_longitude: number;
  radius_km: number;
  coordinates: any;
  is_active: boolean;
}

interface FareBreakdown {
  baseFare: number;
  distanceFare: number;
  timeFare: number;
  surgeFare: number;
  platformFee: number;
  deadheadCharge: number;
  totalFare: number;
  distance: number;
  duration: number;
  deadheadDistance: number;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    
    const { createClient } = await import('npm:@supabase/supabase-js@2.56.1');
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    if (req.method === 'POST') {
      const requestData: FareCalculationRequest = await req.json();
      
      console.log('💰 [FARE-CALC] Starting fare calculation with deadhead logic:', {
        pickup: { lat: requestData.pickup_latitude, lng: requestData.pickup_longitude },
        destination: { lat: requestData.destination_latitude, lng: requestData.destination_longitude },
        vehicle_type: requestData.vehicle_type,
        booking_type: requestData.booking_type || 'regular'
      });

      // Initialize deadheadInfo to prevent undefined variable errors
      let deadheadInfo = {
        applied: false,
        reason: 'Not calculated',
        deadheadDistance: 0,
        deadheadCharge: 0,
        zoneStatus: 'Unknown'
      };

      // Get fare configuration
      const fareConfig = await getFareConfig(supabase, requestData.vehicle_type, requestData.booking_type || 'regular');
      if (!fareConfig) {
        throw new Error(`No fare configuration found for ${requestData.vehicle_type}`);
      }

      // Calculate base fare components
      let distance = requestData.distance_km || calculateHaversineDistance(
        requestData.pickup_latitude,
        requestData.pickup_longitude,
        requestData.destination_latitude,
        requestData.destination_longitude
      );
      
      let duration = requestData.duration_minutes || (distance / 30) * 60; // Estimate 30 km/h

      console.log('📏 [FARE-CALC] Route details:', {
        distance: distance.toFixed(2) + 'km',
        duration: Math.round(duration) + 'min'
      });

      // Try to get accurate road distance using Google Directions API
      let roadDistance = distance;
      let roadDuration = duration;
      
      try {
        console.log('🗺️ [FARE-CALC] Attempting to get road distance via Google Directions...');
        
        const googleApiKey = Deno.env.get('GOOGLE_API_KEY');
        if (googleApiKey && !googleApiKey.includes('placeholder')) {
          const directionsUrl = `https://maps.googleapis.com/maps/api/directions/json?origin=${requestData.pickup_latitude},${requestData.pickup_longitude}&destination=${requestData.destination_latitude},${requestData.destination_longitude}&key=${googleApiKey}`;
          
          const directionsResponse = await fetch(directionsUrl);
          if (directionsResponse.ok) {
            const directionsData = await directionsResponse.json();
            
            if (directionsData.status === 'OK' && directionsData.routes && directionsData.routes.length > 0) {
              const route = directionsData.routes[0];
              const leg = route.legs[0];
              
              roadDistance = leg.distance.value / 1000; // Convert meters to km
              roadDuration = leg.duration.value / 60; // Convert seconds to minutes
              
              console.log('✅ [FARE-CALC] Google Directions API successful:', {
                straight_line_distance: distance.toFixed(2) + 'km',
                road_distance: roadDistance.toFixed(2) + 'km',
                road_duration: Math.round(roadDuration) + 'min',
                distance_difference: (roadDistance - distance).toFixed(2) + 'km',
                source: 'Google Directions API'
              });
            } else {
              console.warn('⚠️ [FARE-CALC] Google Directions API returned no routes, using straight line distance');
            }
          } else {
            console.warn('⚠️ [FARE-CALC] Google Directions API request failed, using straight line distance');
          }
        } else {
          console.warn('⚠️ [FARE-CALC] No Google API key available, using straight line distance');
        }
      } catch (directionsError) {
        console.warn('⚠️ [FARE-CALC] Google Directions API error, using straight line distance:', directionsError.message);
      }
      
      // Use road distance for fare calculation
      distance = roadDistance;
      duration = roadDuration;
      
      console.log('📏 [FARE-CALC] Final distance for fare calculation:', {
        distance: distance.toFixed(2) + 'km',
        duration: Math.round(duration) + 'min',
        source: roadDistance !== distance ? 'Google Directions API (road distance)' : 'Haversine (straight line)'
      });

      // Calculate base fare components using 4km base logic
      const baseFare = fareConfig.base_fare;
      
      let distanceFare = 0;
      const baseKmCovered = 4; // Base fare covers first 4km
      
      if (distance > baseKmCovered) {
        const additionalDistance = distance - baseKmCovered;
        distanceFare = additionalDistance * fareConfig.per_km_rate;
      }
      
      const surgeFare = (baseFare + distanceFare) * (fareConfig.surge_multiplier - 1);
      
      let subtotal = baseFare + distanceFare + surgeFare;
      subtotal = Math.max(subtotal, fareConfig.minimum_fare);
      
      console.log('💰 [FARE-CALC] Base fare calculation:', {
        baseFare,
        distanceFare,
        surgeFare,
        subtotal
      });

      // Calculate deadhead charge for regular rides only
      let deadheadCharge = 0;
      let deadheadDistance = 0;
      
      if ((requestData.booking_type || 'regular') === 'regular') {
        console.log('🎯 [FARE-CALC] Calculating deadhead charge for regular ride...');
        
        // Get both zones
        const { innerRing, outerRing } = await getZones(supabase);
        
        if (innerRing && outerRing) {
          console.log('🎯 [FARE-CALC] Found both zones for deadhead calculation');
          
          const destinationPoint = { latitude: requestData.destination_latitude, longitude: requestData.destination_longitude };
          
          // Check zone status
          const isInInnerRing = !isPointOutsideCircularZone(destinationPoint, innerRing);
          const isInOuterRing = !isPointOutsideCircularZone(destinationPoint, outerRing);
          
          console.log('🎯 [FARE-CALC] Zone analysis:', {
            destination: destinationPoint,
            isInInnerRing,
            isInOuterRing,
            zoneStatus: isInInnerRing ? 'Inner Ring' : isInOuterRing ? 'Between Inner and Outer Ring' : 'Outside Outer Ring (Outstation)'
          });
          
          // Apply deadhead charge only if destination is between inner and outer ring
          if (!isInInnerRing && isInOuterRing) {
            console.log('🎯 [FARE-CALC] Destination is between Inner and Outer Ring - applying deadhead charge');
            
            // Calculate deadhead distance (from drop-off to inner ring boundary)
            deadheadDistance = calculateDeadheadDistance(destinationPoint, innerRing);
            
            // Apply deadhead charge: (deadhead distance / 2) * per km rate
            deadheadCharge = (deadheadDistance / 2) * fareConfig.per_km_rate;
            
            // Update deadheadInfo
            deadheadInfo = {
              applied: true,
              reason: 'Destination between Inner and Outer Ring',
              deadheadDistance,
              deadheadCharge,
              zoneStatus: 'Between Inner and Outer Ring'
            };
            
            console.log('🎯 [FARE-CALC] Deadhead calculation:', {
              destinationOutsideInnerRing: true,
              destinationInsideOuterRing: true,
              deadheadDistance: deadheadDistance.toFixed(2) + 'km',
              deadheadCharge: '₹' + deadheadCharge.toFixed(2),
              calculation: `(${deadheadDistance.toFixed(2)}km / 2) × ₹${fareConfig.per_km_rate}/km = ₹${deadheadCharge.toFixed(2)}`
            });
          } else if (isInInnerRing) {
            console.log('🎯 [FARE-CALC] Destination is within Inner Ring - no deadhead charge');
            deadheadInfo = {
              applied: false,
              reason: 'Destination within Inner Ring',
              deadheadDistance: 0,
              deadheadCharge: 0,
              zoneStatus: 'Inner Ring'
            };
          } else if (!isInOuterRing) {
            console.log('🎯 [FARE-CALC] Destination is outside Outer Ring - this should be handled as outstation (no deadhead charge in regular fare)');
            deadheadInfo = {
              applied: false,
              reason: 'Destination outside service area (outstation)',
              deadheadDistance: 0,
              deadheadCharge: 0,
              zoneStatus: 'Outside Outer Ring'
            };
          }
        } else {
          console.warn('⚠️ [FARE-CALC] Inner Ring or Outer Ring zone not found - no deadhead charge applied');
          if (!innerRing) console.warn('⚠️ [FARE-CALC] Inner Ring zone missing');
          if (!outerRing) console.warn('⚠️ [FARE-CALC] Outer Ring zone missing');
          deadheadInfo = {
            applied: false,
            reason: 'Zones not found in database',
            deadheadDistance: 0,
            deadheadCharge: 0,
            zoneStatus: 'Zones missing'
          };
        }
      } else {
        console.log('🎯 [FARE-CALC] Non-regular booking type - no deadhead charge applied');
        deadheadInfo = {
          applied: false,
          reason: 'Non-regular booking type',
          deadheadDistance: 0,
          deadheadCharge: 0,
          zoneStatus: 'N/A for ' + (requestData.booking_type || 'regular')
        };
      }

      // Calculate final total fare including deadhead charges
      const totalFareBeforeDeadhead = subtotal;
      const totalFare = subtotal + deadheadCharge;
      
      console.log('💰 [FARE-CALC] ===== FINAL TOTAL FARE CALCULATION =====');
      console.log('💰 [FARE-CALC] Total fare breakdown:', {
        baseFare: '₹' + baseFare.toFixed(2),
        distanceFare: '₹' + distanceFare.toFixed(2),
        surgeFare: '₹' + surgeFare.toFixed(2),
        subtotal: '₹' + subtotal.toFixed(2),
        deadheadCharge: '₹' + deadheadCharge.toFixed(2),
        totalFareBeforeDeadhead: '₹' + totalFareBeforeDeadhead.toFixed(2),
        totalFareAfterDeadhead: '₹' + totalFare.toFixed(2),
        calculation: `₹${baseFare.toFixed(2)} + ₹${distanceFare.toFixed(2)} + ₹${surgeFare.toFixed(2)} + ₹${deadheadCharge.toFixed(2)} = ₹${totalFare.toFixed(2)}`,
        deadheadApplied: deadheadCharge > 0,
        deadheadDistance: deadheadDistance.toFixed(4) + 'km'
      });
      
      // Validate that deadhead charge was properly added
      const expectedTotal = baseFare + distanceFare + surgeFare + deadheadCharge;
      if (Math.abs(totalFare - expectedTotal) > 0.01) {
        console.error('❌ [FARE-CALC] TOTAL FARE MISMATCH:', {
          calculatedTotal: totalFare,
          expectedTotal: expectedTotal,
          difference: Math.abs(totalFare - expectedTotal),
          components: { baseFare, distanceFare, surgeFare, deadheadCharge }
        });
      } else {
        console.log('✅ [FARE-CALC] Total fare calculation verified correct');
      }

      const fareBreakdown: FareBreakdown = {
        baseFare: Math.round(baseFare),
        distanceFare: Math.round(distanceFare),
        timeFare: 0,
        surgeFare: Math.round(surgeFare),
        platformFee: 0,
        deadheadCharge: Math.round(deadheadCharge),
        totalFare: Math.round(totalFare),
        distance: Math.round(distance * 100) / 100,
        duration: Math.round(duration),
        deadheadDistance: Math.round(deadheadDistance * 100) / 100,
      };

      console.log('💰 [FARE-CALC] ===== FINAL FARE BREAKDOWN OBJECT =====');
      console.log('💰 [FARE-CALC] fareBreakdown object being returned:', {
        baseFare: fareBreakdown.baseFare,
        distanceFare: fareBreakdown.distanceFare,
        timeFare: fareBreakdown.timeFare,
        surgeFare: fareBreakdown.surgeFare,
        platformFee: fareBreakdown.platformFee,
        deadheadCharge: fareBreakdown.deadheadCharge,
        totalFare: fareBreakdown.totalFare,
        distance: fareBreakdown.distance,
        duration: fareBreakdown.duration,
        deadheadDistance: fareBreakdown.deadheadDistance,
        verification: {
          deadheadIncluded: fareBreakdown.deadheadCharge > 0,
          totalIsCorrect: fareBreakdown.totalFare === Math.round(baseFare + distanceFare + surgeFare + deadheadCharge),
          manualTotal: Math.round(baseFare + distanceFare + surgeFare + deadheadCharge)
        }
      });

      return new Response(
        JSON.stringify({
          success: true,
          fareBreakdown,
          config: fareConfig,
          deadheadInfo
        }),
        {
          headers: {
            'Content-Type': 'application/json',
            ...corsHeaders,
          },
        }
      );
    }

    return new Response(
      JSON.stringify({ error: 'Method not allowed' }),
      {
        status: 405,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      }
    );
  } catch (error) {
    console.error('❌ [FARE-CALC] Error:', error);
    return new Response(
      JSON.stringify({ 
        success: false, 
        error: error.message 
      }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      }
    );
  }
});

// Helper function to get both Inner Ring and Outer Ring zones
async function getZones(supabase: any): Promise<{ innerRing: Zone | null; outerRing: Zone | null }> {
  try {
    console.log('🔍 [FARE-CALC] Fetching inner and outer ring zones...');
    
    const { data: zones, error } = await supabase
      .from('zones')
      .select('*')
      .in('name', ['Inner Ring', 'Outer Ring'])
      .eq('is_active', true);

    if (error) {
      console.error('❌ [FARE-CALC] Error fetching zones:', error);
      return { innerRing: null, outerRing: null };
    }

    if (!zones || zones.length === 0) {
      console.warn('⚠️ [FARE-CALC] No zones found in database');
      return { innerRing: null, outerRing: null };
    }

    const innerRing = zones.find(z => z.name === 'Inner Ring') || null;
    const outerRing = zones.find(z => z.name === 'Outer Ring') || null;

    console.log('✅ [FARE-CALC] Zones found:', {
      innerRing: innerRing ? {
        id: innerRing.id,
        name: innerRing.name,
        center: { lat: innerRing.center_latitude, lng: innerRing.center_longitude },
        radius: innerRing.radius_km
      } : null,
      outerRing: outerRing ? {
        id: outerRing.id,
        name: outerRing.name,
        center: { lat: outerRing.center_latitude, lng: outerRing.center_longitude },
        radius: outerRing.radius_km
      } : null
    });

    return { innerRing, outerRing };
  } catch (error) {
    console.error('❌ [FARE-CALC] Exception fetching zones:', error);
    return { innerRing: null, outerRing: null };
  }
}

// Helper function to get fare configuration
async function getFareConfig(supabase: any, vehicleType: string, bookingType: string): Promise<FareConfig | null> {
  try {
    console.log('💰 [FARE-CALC] Fetching fare config:', { vehicleType, bookingType });
    
    const { data, error } = await supabase
      .from('fare_matrix')
      .select('vehicle_type, base_fare, per_km_rate, minimum_fare, surge_multiplier, platform_fee')
      .eq('vehicle_type', vehicleType)
      .eq('booking_type', bookingType)
      .eq('is_active', true)
      .single();

    if (error || !data) {
      console.error('❌ [FARE-CALC] Error fetching fare config:', error);
      return null;
    }

    console.log('✅ [FARE-CALC] Fare config loaded:', {
      vehicle_type: data.vehicle_type,
      base_fare: data.base_fare,
      per_km_rate: data.per_km_rate,
      minimum_fare: data.minimum_fare,
      surge_multiplier: data.surge_multiplier
    });

    return {
      vehicle_type: data.vehicle_type,
      base_fare: data.base_fare,
      per_km_rate: data.per_km_rate,
      minimum_fare: data.minimum_fare,
      surge_multiplier: data.surge_multiplier,
    };
  } catch (error) {
    console.error('❌ [FARE-CALC] Exception fetching fare config:', error);
    return null;
  }
}

// Helper function to check if point is outside circular zone
function isPointOutsideCircularZone(
  point: { latitude: number; longitude: number },
  zone: Zone
): boolean {
  const distanceToCenter = calculateHaversineDistance(
    point.latitude,
    point.longitude,
    zone.center_latitude,
    zone.center_longitude
  );
  
  const isOutside = distanceToCenter > zone.radius_km;
  
  console.log('🎯 [FARE-CALC] Zone boundary check:', {
    point,
    zoneName: zone.name,
    zoneCenter: { lat: zone.center_latitude, lng: zone.center_longitude },
    zoneRadius: zone.radius_km + 'km',
    distanceToCenter: distanceToCenter.toFixed(2) + 'km',
    isOutside,
    calculation: `${distanceToCenter.toFixed(2)}km ${isOutside ? '>' : '≤'} ${zone.radius_km}km`
  });
  
  return isOutside;
}

// Helper function to calculate deadhead distance
function calculateDeadheadDistance(
  dropOffPoint: { latitude: number; longitude: number },
  innerRingZone: Zone
): number {
  // Distance from drop-off point to center of inner ring
  const distanceToCenter = calculateHaversineDistance(
    dropOffPoint.latitude,
    dropOffPoint.longitude,
    innerRingZone.center_latitude,
    innerRingZone.center_longitude
  );
  
  // Deadhead distance = distance to center - radius (distance to boundary)
  const deadheadDistance = Math.max(0, distanceToCenter - innerRingZone.radius_km);
  
  console.log('🎯 [FARE-CALC] Deadhead distance calculation:', {
    dropOffPoint,
    innerRingCenter: { lat: innerRingZone.center_latitude, lng: innerRingZone.center_longitude },
    innerRingRadius: innerRingZone.radius_km + 'km',
    distanceToCenter: distanceToCenter.toFixed(2) + 'km',
    deadheadDistance: deadheadDistance.toFixed(2) + 'km',
    calculation: `max(0, ${distanceToCenter.toFixed(2)} - ${innerRingZone.radius_km}) = ${deadheadDistance.toFixed(2)}km`
  });
  
  return deadheadDistance;
}

// Haversine distance calculation
function calculateHaversineDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth's radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}