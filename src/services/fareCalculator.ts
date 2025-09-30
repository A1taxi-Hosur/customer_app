import { supabase } from '../utils/supabase';
import { googleMapsService } from './googleMapsService';
import { enhancedLocationService } from './enhancedLocationService';

export interface FareBreakdown {
  baseFare: number;
  distanceFare: number;
  timeFare: number;
  surgeFare: number;
  platformFee: number;
  deadheadCharge: number;
  deadheadCharge: number;
  totalFare: number;
  distance: number;
  duration: number;
  deadheadDistance: number;
  deadheadDistance: number;
}

export interface FareConfig {
  vehicle_type: string;
  base_fare: number;
  per_km_rate: number;
  per_minute_rate: number;
  minimum_fare: number;
  surge_multiplier: number;
  platform_fee_percent: number;
}

class FareCalculator {
  private fareConfigCache = new Map<string, { config: FareConfig; timestamp: number }>();
  private routeCache = new Map<string, { route: any; timestamp: number }>();
  private readonly CACHE_DURATION = 10 * 60 * 1000; // 10 minutes

  async getFareConfig(vehicleType: string): Promise<FareConfig | null> {
    try {
      // Always fetch fresh data from database to ensure accuracy
      console.log('🔄 Fetching FRESH fare config from database for vehicle_type:', vehicleType);
      console.log('🔍 Query parameters:', {
        vehicle_type: vehicleType,
        booking_type: 'regular',
        is_active: true
      });

      // Fetch from database
      const { data, error } = await supabase
        .from('fare_matrix')
        .select('vehicle_type, base_fare, per_km_rate, minimum_fare, surge_multiplier')
        .eq('vehicle_type', vehicleType)
        .eq('booking_type', 'regular')
        .eq('is_active', true)
        .single();

      console.log('📊 Database query result:', {
        hasData: !!data,
        error: error?.message,
        rawData: data
      });

      if (error || !data) {
        console.error(`❌ Database error or no data for ${vehicleType}:`, {
          error: error?.message,
          code: error?.code,
          details: error?.details,
          hint: error?.hint,
          data: data
        });
        console.log('🔄 Using fallback configuration');
        return this.getFallbackConfig(vehicleType);
      }

      console.log('✅ ACTUAL DATABASE VALUES for', vehicleType, ':', {
        vehicle_type: data.vehicle_type,
        base_fare: data.base_fare,
        per_km_rate: data.per_km_rate,
        minimum_fare: data.minimum_fare,
        surge_multiplier: data.surge_multiplier
      });

      const config: FareConfig = {
        vehicle_type: data.vehicle_type,
        base_fare: Number(data.base_fare),
        per_km_rate: Number(data.per_km_rate),
        minimum_fare: Number(data.minimum_fare),
        surge_multiplier: Number(data.surge_multiplier),
      };

      console.log('🔢 Converted to numbers:', {
        base_fare: config.base_fare,
        per_km_rate: config.per_km_rate,
        minimum_fare: config.minimum_fare,
        surge_multiplier: config.surge_multiplier
      });

      return config;
    } catch (error) {
      console.error('Error fetching fare config:', error);
      return this.getFallbackConfig(vehicleType);
    }
  }

  // Get all vehicle types with their configs
  async getAllVehicleConfigs(): Promise<FareConfig[]> {
    try {
      console.log('📊 Loading all vehicle configs from fare_matrix table for booking_type=regular');
      
      const { data, error } = await supabase
        .from('fare_matrix')
        .select('vehicle_type, base_fare, per_km_rate, minimum_fare, surge_multiplier')
        .eq('booking_type', 'regular')
        .eq('is_active', true)
        .order('vehicle_type');

      if (error || !data || data.length === 0) {
        console.warn('❌ No fare configs found in fare_matrix table for booking_type=regular:', error);
        console.log('🔄 Using fallback configurations');
        return this.getAllFallbackConfigs();
      }

      console.log('✅ Loaded', data.length, 'fare configs from fare_matrix table:', 
        data.map(c => ({ vehicle_type: c.vehicle_type, base_fare: c.base_fare, per_km_rate: c.per_km_rate }))
      );

      // Cache all configs
      data.forEach(config => {
        this.fareConfigCache.set(config.vehicle_type, {
          config: {
            vehicle_type: config.vehicle_type,
            base_fare: config.base_fare,
            per_km_rate: config.per_km_rate,
            minimum_fare: config.minimum_fare,
            surge_multiplier: config.surge_multiplier,
          },
          timestamp: Date.now(),
        });
      });

      return data.map(config => ({
        vehicle_type: config.vehicle_type,
        base_fare: config.base_fare,
        per_km_rate: config.per_km_rate,
        minimum_fare: config.minimum_fare,
        surge_multiplier: config.surge_multiplier,
      }));
    } catch (error) {
      console.error('Error fetching all fare configs:', error);
      return this.getAllFallbackConfigs();
    }
  }

  // Calculate fare for a trip
  async calculateFare(
    pickupCoords: { latitude: number; longitude: number },
    destinationCoords: { latitude: number; longitude: number },
    vehicleType: string
  ): Promise<FareBreakdown | null> {
    try {
      console.log('💰 [FARE-CALC] Input parameters:', {
        vehicleType,
        pickup: pickupCoords,
        destination: destinationCoords,
        timestamp: new Date().toISOString(),
        supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL ? 'SET' : 'MISSING',
        supabaseKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ? 'SET' : 'MISSING'
      });
      
      // ALWAYS use edge function for deadhead calculation with zone logic
      console.log('🎯 [FARE-CALC] Using edge function for deadhead calculation...');
      
      // Validate Supabase URL before making request
      const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
      const supabaseKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
      
      console.log('🔍 [FARE-CALC] Environment validation:', {
        supabaseUrl: supabaseUrl ? 'SET' : 'MISSING',
        supabaseKey: supabaseKey ? 'SET' : 'MISSING',
        urlValid: supabaseUrl && !supabaseUrl.includes('placeholder'),
        keyValid: supabaseKey && !supabaseKey.includes('placeholder')
      });
      
      if (!supabaseUrl || supabaseUrl.includes('placeholder')) {
        console.error('❌ [FARE-CALC] Invalid or missing SUPABASE_URL, using fallback calculation');
        throw new Error('Supabase URL not configured');
      }
      
      if (!supabaseKey || supabaseKey.includes('placeholder')) {
        console.error('❌ [FARE-CALC] Invalid or missing SUPABASE_ANON_KEY, using fallback calculation');
        throw new Error('Supabase key not configured');
      }
      
      const edgeFunctionUrl = `${supabaseUrl}/functions/v1/fare-calculation`;
      console.log('🎯 [FARE-CALC] Edge function URL:', edgeFunctionUrl);
      
      try {
        console.log('📡 [FARE-CALC] Making request to edge function...');
        const requestBody = {
          pickup_latitude: pickupCoords.latitude,
          pickup_longitude: pickupCoords.longitude,
          destination_latitude: destinationCoords.latitude,
          destination_longitude: destinationCoords.longitude,
          vehicle_type: vehicleType,
          booking_type: 'regular',
        };
        
        console.log('📡 [FARE-CALC] Request body:', requestBody);
        
        const response = await fetch(edgeFunctionUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${supabaseKey}`,
          },
          body: JSON.stringify(requestBody),
        });

        console.log('📡 [FARE-CALC] Edge function response status:', response.status);
        
        if (!response.ok) {
          const errorText = await response.text();
          console.error('❌ [FARE-CALC] Edge function HTTP error:', response.status, response.statusText, errorText);
          throw new Error(`Edge function failed: ${response.status} ${response.statusText}`);
        }

        const result = await response.json();
        console.log('📊 [FARE-CALC] Edge function raw result for Bagalur:', result);
        
        if (!result.success) {
          console.error('❌ [FARE-CALC] Edge function returned error:', result.error);
          throw new Error(`Edge function error: ${result.error}`);
        }

        // Validate that fareBreakdown exists and has required properties
        if (!result.fareBreakdown || typeof result.fareBreakdown !== 'object') {
          console.error('❌ [FARE-CALC] Edge function returned invalid fareBreakdown for', vehicleType, ':', result.fareBreakdown);
          throw new Error(`Edge function returned invalid fareBreakdown for ${vehicleType}`);
        }

        // Validate required fareBreakdown properties
        const requiredProps = ['baseFare', 'distanceFare', 'deadheadCharge', 'totalFare'];
        const missingProps = requiredProps.filter(prop => typeof result.fareBreakdown[prop] !== 'number');
        
        if (missingProps.length > 0) {
          console.error('❌ [FARE-CALC] Edge function fareBreakdown missing required properties for', vehicleType, ':', missingProps);
          throw new Error(`Edge function fareBreakdown missing properties for ${vehicleType}: ${missingProps.join(', ')}`);
        }
        console.log('✅ [FARE-CALC] ===== EDGE FUNCTION SUCCESS WITH DEADHEAD FOR BAGALUR =====');
        console.log('✅ [FARE-CALC] Complete fare breakdown:', {
          baseFare: `₹${result.fareBreakdown.baseFare}`,
          distanceFare: `₹${result.fareBreakdown.distanceFare}`,
          timeFare: `₹${result.fareBreakdown.timeFare}`,
          surgeFare: `₹${result.fareBreakdown.surgeFare}`,
          platformFee: `₹${result.fareBreakdown.platformFee}`,
          deadheadCharge: `₹${result.fareBreakdown.deadheadCharge}`,
          deadheadDistance: `${result.fareBreakdown.deadheadDistance}km`,
          totalFare: `₹${result.fareBreakdown.totalFare}`,
          deadheadInfo: result.deadheadInfo,
          formula: `₹${result.fareBreakdown.baseFare} + ₹${result.fareBreakdown.distanceFare} + ₹${result.fareBreakdown.timeFare} + ₹${result.fareBreakdown.surgeFare} + ₹${result.fareBreakdown.platformFee} + ₹${result.fareBreakdown.deadheadCharge} = ₹${result.fareBreakdown.totalFare}`,
          bagalurSpecific: 'This should show deadhead charges for Bagalur destination'
        });

        console.log('✅ [FARE-CALC] Deadhead analysis for Bagalur:', {
          destination: destinationCoords,
          deadheadApplied: result.fareBreakdown.deadheadCharge > 0,
          deadheadReason: result.deadheadInfo?.reason || 'Unknown',
          zoneStatus: result.deadheadInfo?.applied ? 'Between Inner and Outer Ring' : 'Within Inner Ring or Outside Service Area',
          expectedForBagalur: 'Should be between Inner and Outer Ring with deadhead charge'
        });
        
        return result.fareBreakdown;
      } catch (edgeError) {
        console.error('❌ [FARE-CALC] Edge function failed completely for', vehicleType, ':', edgeError.message);
        console.error('❌ [FARE-CALC] This means deadhead charges will NOT be applied');
        console.warn('⚠️ [FARE-CALC] Using fallback calculation without deadhead charges');
        return this.calculateFareFallback(pickupCoords, destinationCoords, vehicleType);
      }
    } catch (error) {
      console.error('❌ [FARE-CALC] Fatal error in calculateFare:', error);
      return null;
    }
  }

  // Fallback calculation without deadhead charges (if edge function fails)
  private async calculateFareFallback(
    pickupCoords: { latitude: number; longitude: number },
    destinationCoords: { latitude: number; longitude: number },
    vehicleType: string
  ): Promise<FareBreakdown | null> {
    try {
      console.log('🔄 Using fallback fare calculation with deadhead charges');
      
      // Get route information
      const routeInfo = await this.getRouteInfo(pickupCoords, destinationCoords);
      if (!routeInfo) {
        console.error('Failed to get route information');
        return null;
      }

      // Get fare configuration
      const fareConfig = await this.getFareConfig(vehicleType);
      if (!fareConfig) {
        console.error('Failed to get fare configuration');
        return null;
      }

      // Calculate deadhead charges for fallback
      const deadheadResult = await this.calculateDeadheadCharges(destinationCoords, fareConfig.per_km_rate);
      
      // Calculate fare components using 4km base logic
      const baseFare = Number(fareConfig.base_fare);
      
      let distanceFare = 0;
      const baseKmCovered = 4;
      
      if (routeInfo.distance > baseKmCovered) {
        const additionalDistance = routeInfo.distance - baseKmCovered;
        distanceFare = additionalDistance * Number(fareConfig.per_km_rate);
      }
      
      const surgeFare = (baseFare + distanceFare) * (Number(fareConfig.surge_multiplier) - 1);
      
      let subtotal = baseFare + distanceFare + surgeFare;
      subtotal = Math.max(subtotal, fareConfig.minimum_fare);
      
      const totalFare = subtotal + deadheadResult.charge;
      
      console.log('💰 [FARE-CALC] Fallback calculation with deadhead:', {
        baseFare,
        distanceFare,
        surgeFare,
        deadheadCharge: deadheadResult.charge,
        deadheadDistance: deadheadResult.distance,
        subtotal,
        totalFare,
        formula: `₹${baseFare} + ₹${distanceFare} + ₹${surgeFare} + ₹${deadheadResult.charge} = ₹${totalFare}`
      });

      return {
        baseFare: Math.round(baseFare),
        distanceFare: Math.round(distanceFare),
        timeFare: 0,
        surgeFare: Math.round(surgeFare),
        platformFee: 0,
        deadheadCharge: Math.round(deadheadResult.charge),
        totalFare: Math.round(totalFare),
        distance: Math.round(routeInfo.distance * 100) / 100,
        duration: Math.round(routeInfo.duration),
        deadheadDistance: Math.round(deadheadResult.distance * 100) / 100,
      };
    } catch (error) {
      console.error('Error in fallback fare calculation:', error);
      // Return emergency fallback instead of null
      console.log('🚨 [FARE-CALC] Fallback failed, using emergency calculation');
      return this.getEmergencyFallbackFare(vehicleType, pickupCoords, destinationCoords);
    }
  }

  // Calculate fare for specific booking type
  async calculateFareForBookingType(
    pickupCoords: { latitude: number; longitude: number },
    destinationCoords: { latitude: number; longitude: number },
    vehicleType: string,
    bookingType: string
  ): Promise<FareBreakdown | null> {
    try {
      // Get route information
      const routeInfo = await this.getRouteInfo(pickupCoords, destinationCoords);
      if (!routeInfo) {
        console.error('Failed to get route information');
        return null;
      }

      // Get fare configuration for specific booking type
      const fareConfig = await this.getFareConfigForBookingType(vehicleType, bookingType);
      if (!fareConfig) {
        console.error('Failed to get fare configuration for booking type:', bookingType);
        return null;
      }

      // Calculate fare components
      const baseFare = fareConfig.base_fare;
      const distanceFare = routeInfo.distance * fareConfig.per_km_rate;
      const surgeFare = (baseFare + distanceFare) * (fareConfig.surge_multiplier - 1);
      
      let totalFare = baseFare + distanceFare + surgeFare;
      totalFare = Math.max(totalFare, fareConfig.minimum_fare);

      return {
        baseFare: Math.round(baseFare),
        distanceFare: Math.round(distanceFare),
        timeFare: 0,
        surgeFare: Math.round(surgeFare),
        platformFee: 0,
        totalFare: Math.round(totalFare),
        distance: Math.round(routeInfo.distance * 100) / 100,
        duration: Math.round(routeInfo.duration),
      };
    } catch (error) {
      console.error('Error calculating fare for booking type:', error);
      return null;
    }
  }

  // Get fare configuration for specific booking type
  async getFareConfigForBookingType(vehicleType: string, bookingType: string): Promise<FareConfig | null> {
    try {
      // Check cache first
      const cacheKey = `${vehicleType}_${bookingType}`;
      const cached = this.fareConfigCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp) < this.CACHE_DURATION) {
        return cached.config;
      }

      // Fetch from database
      const { data, error } = await supabase
        .from('fare_matrix')
        .select('*')
        .eq('vehicle_type', vehicleType)
        .eq('booking_type', bookingType)
        .eq('is_active', true)
        .single();

      if (error || !data) {
        console.warn(`No fare config found for ${vehicleType} with booking type ${bookingType}, using fallback`);
        return this.getFallbackConfigForBookingType(vehicleType, bookingType);
      }

      const config: FareConfig = {
        vehicle_type: data.vehicle_type,
        base_fare: data.base_fare,
        per_km_rate: data.per_km_rate,
        per_minute_rate: data.per_minute_rate,
        minimum_fare: data.minimum_fare,
        surge_multiplier: data.surge_multiplier,
        platform_fee_percent: data.platform_fee_percent,
      };

      // Cache the result
      this.fareConfigCache.set(cacheKey, {
        config,
        timestamp: Date.now(),
      });

      return config;
    } catch (error) {
      console.error('Error fetching fare config for booking type:', error);
      return this.getFallbackConfigForBookingType(vehicleType, bookingType);
    }
  }

  // Get all vehicle configs for specific booking type
  async getAllVehicleConfigsForBookingType(bookingType: string): Promise<FareConfig[]> {
    try {
      const { data, error } = await supabase
        .from('fare_matrix')
        .select('*')
        .eq('booking_type', bookingType)
        .eq('is_active', true)
        .order('vehicle_type');

      if (error || !data || data.length === 0) {
        console.warn(`No fare configs found for booking type ${bookingType}, using fallback`);
        return this.getAllFallbackConfigsForBookingType(bookingType);
      }

      // Cache all configs
      data.forEach(config => {
        const cacheKey = `${config.vehicle_type}_${bookingType}`;
        this.fareConfigCache.set(cacheKey, {
          config: {
            vehicle_type: config.vehicle_type,
            base_fare: config.base_fare,
            per_km_rate: config.per_km_rate,
            per_minute_rate: config.per_minute_rate,
            minimum_fare: config.minimum_fare,
            surge_multiplier: config.surge_multiplier,
            platform_fee_percent: config.platform_fee_percent,
          },
          timestamp: Date.now(),
        });
      });

      return data.map(config => ({
        vehicle_type: config.vehicle_type,
        base_fare: config.base_fare,
        per_km_rate: config.per_km_rate,
        per_minute_rate: config.per_minute_rate,
        minimum_fare: config.minimum_fare,
        surge_multiplier: config.surge_multiplier,
        platform_fee_percent: config.platform_fee_percent,
      }));
    } catch (error) {
      console.error('Error fetching all fare configs for booking type:', error);
      return this.getAllFallbackConfigsForBookingType(bookingType);
    }
  }

  // Get outstation fare configuration for vehicle type
  async getOutstationFareConfig(vehicleType: string): Promise<any | null> {
    try {
      console.log('🔍 Fetching outstation fare config for vehicle type:', vehicleType);
      
      // Check cache first
      const cacheKey = `outstation_${vehicleType}`;
      const cached = this.fareConfigCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp) < this.CACHE_DURATION) {
        console.log('✅ Using cached outstation config for', vehicleType, ':', cached.config);
        return cached.config;
      }

      // Fetch from outstation_fares table
      const { data, error } = await supabase
        .from('outstation_fares')
        .select('*')
        .eq('vehicle_type', vehicleType)
        .eq('is_active', true)
        .single();

      if (error || !data) {
        console.warn(`❌ No outstation fare config found for ${vehicleType} in database:`, error);
        console.log('🔄 Using fallback outstation config');
        return this.getFallbackOutstationConfig(vehicleType);
      }

      console.log('✅ Loaded outstation config from database for', vehicleType, ':', {
        base_fare: data.base_fare,
        per_km_rate: data.per_km_rate,
        driver_allowance: data.driver_allowance_per_day,
        night_charge_percent: data.night_charge_percent,
        minimum_distance: data.minimum_distance_km
      });

      // Cache the result
      this.fareConfigCache.set(cacheKey, {
        config: data,
        timestamp: Date.now(),
      });

      return data;
    } catch (error) {
      console.error('Error fetching outstation fare config:', error);
      return this.getFallbackOutstationConfig(vehicleType);
    }
  }

  // Calculate outstation fare using outstation_fares table
  async calculateOutstationFare(
    pickupCoords: { latitude: number; longitude: number },
    destinationCoords: { latitude: number; longitude: number },
    vehicleType: string,
    isRoundTrip: boolean = false
  ): Promise<FareBreakdown | null> {
    try {
      console.log('💰 Calculating outstation fare for:', {
        vehicleType,
        isRoundTrip,
        pickup: pickupCoords,
        destination: destinationCoords
      });

      // Get route information
      const routeInfo = await this.getRouteInfo(pickupCoords, destinationCoords);
      if (!routeInfo) {
        console.error('Failed to get route information for outstation');
        return null;
      }

      console.log('🗺️ Route info:', routeInfo);

      // Get outstation fare configuration
      const outstationConfig = await this.getOutstationFareConfig(vehicleType);
      if (!outstationConfig) {
        console.error('Failed to get outstation fare configuration');
        return null;
      }

      console.log('💰 Using outstation config from database:', {
        vehicle_type: outstationConfig.vehicle_type,
        per_km_rate: outstationConfig.per_km_rate,
        driver_allowance_per_day: outstationConfig.driver_allowance_per_day
      });

      const oneWayDistance = routeInfo.distance;
      
      // Get exact values from database
      const perKmRate = Number(outstationConfig.per_km_rate);
      const driverAllowancePerDay = Number(outstationConfig.driver_allowance_per_day);
      
      let totalFare = 0;
      
      if (!isRoundTrip) {
        // ONE WAY TRIP: Simple formula - Km travelled × price per km × 2
        totalFare = oneWayDistance * perKmRate * 2;
        
        console.log('💰 ONE WAY CALCULATION:', {
          formula: `${oneWayDistance}km × ₹${perKmRate}/km × 2 = ₹${totalFare}`,
          distance: oneWayDistance,
          rate: perKmRate,
          total: totalFare
        });
      } else {
        // ROUND TRIP: Calculate based on days and daily allowance
        const dailyKmLimit = 300; // 300km per day allowance
        const numberOfDays = 1; // For now, assume 1 day
        const totalKmAllowance = dailyKmLimit * numberOfDays;
        const totalKmTravelled = oneWayDistance * 2; // Round trip distance
        
        if (totalKmTravelled <= totalKmAllowance) {
          // Within allowance: 300km × days × rate + Driver allowance × days
          totalFare = (dailyKmLimit * numberOfDays * perKmRate) + (driverAllowancePerDay * numberOfDays);
        } else {
          // Exceeds allowance: Actual km travelled × rate + Driver allowance × days
          totalFare = (totalKmTravelled * perKmRate) + (driverAllowancePerDay * numberOfDays);
        }
      }

      const finalBreakdown = {
        baseFare: Math.round(oneWayDistance * perKmRate),
        distanceFare: Math.round(oneWayDistance * perKmRate),
        timeFare: Math.round(driverAllowancePerDay),
        surgeFare: 0, // No surge for outstation
        platformFee: 0,
        totalFare: Math.round(totalFare),
        distance: Math.round(routeInfo.distance * 100) / 100,
        duration: Math.round(routeInfo.duration),
      };

      console.log('💰 Final outstation fare:', {
        calculation: isRoundTrip ? 'Round trip' : `${oneWayDistance}km × ₹${perKmRate} × 2 = ₹${totalFare}`,
        totalFare: Math.round(totalFare)
      });

      return finalBreakdown;
    } catch (error) {
      console.error('Error calculating outstation fare:', error);
      return null;
    }
  }

  // Get all outstation fare configs
  async getAllOutstationFareConfigs(): Promise<any[]> {
    try {
      const { data, error } = await supabase
        .from('outstation_fares')
        .select('*')
        .eq('is_active', true)
        .order('vehicle_type');

      if (error || !data || data.length === 0) {
        console.warn('No outstation fare configs found, using fallback');
        return this.getAllFallbackOutstationConfigs();
      }

      // Cache all configs
      data.forEach(config => {
        const cacheKey = `outstation_${config.vehicle_type}`;
        this.fareConfigCache.set(cacheKey, {
          config,
          timestamp: Date.now(),
        });
      });

      return data;
    } catch (error) {
      console.error('Error fetching all outstation fare configs:', error);
      return this.getAllFallbackOutstationConfigs();
    }
  }

  // Get route information with caching
  private async getRouteInfo(
    pickup: { latitude: number; longitude: number },
    destination: { latitude: number; longitude: number }
  ): Promise<{ distance: number; duration: number } | null> {
    try {
      // Create cache key
      const cacheKey = `${pickup.latitude.toFixed(4)},${pickup.longitude.toFixed(4)}-${destination.latitude.toFixed(4)},${destination.longitude.toFixed(4)}`;
      
      // Check cache
      const cached = this.routeCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp) < this.CACHE_DURATION) {
        console.log('🗺️ Using cached route info for distance calculation');
        return cached.route;
      }

      console.log('🗺️ Fetching fresh route info from Google Maps Directions API...');
      
      // Try Google Directions API first
      const directions = await googleMapsService.getDirections(
        { lat: pickup.latitude, lng: pickup.longitude },
        { lat: destination.latitude, lng: destination.longitude }
      );

      let routeInfo;
      if (directions) {
        console.log('✅ Google Directions API successful:', {
          distance_text: directions.distance.text,
          distance_km: (directions.distance.value / 1000).toFixed(2),
          duration_text: directions.duration.text,
          duration_minutes: (directions.duration.value / 60).toFixed(1)
        });
        
        routeInfo = {
          distance: directions.distance.value / 1000, // Convert to km
          duration: directions.duration.value / 60, // Convert to minutes
        };
      } else {
        console.warn('⚠️ Google Directions API failed, using haversine fallback');
        // Fallback to haversine calculation
        const distance = enhancedLocationService.calculateHaversineDistance(
          pickup.latitude,
          pickup.longitude,
          destination.latitude,
          destination.longitude
        );
        console.log('📏 Haversine fallback distance:', distance.toFixed(2) + 'km');
        routeInfo = {
          distance,
          duration: (distance / 30) * 60, // Assume 30 km/h average speed
        };
      }

      // Cache the result
      this.routeCache.set(cacheKey, {
        route: routeInfo,
        timestamp: Date.now(),
      });

      return routeInfo;
    } catch (error) {
      console.error('Error getting route info:', error);
      console.log('🔄 Using haversine calculation as final fallback');
      
      // Final fallback to haversine calculation
      const distance = enhancedLocationService.calculateHaversineDistance(
        pickup.latitude,
        pickup.longitude,
        destination.latitude,
        destination.longitude
      );
      
      console.log('📏 Final fallback distance:', distance.toFixed(2) + 'km');
      
      return {
        distance,
        duration: (distance / 30) * 60,
      };
    }
  }

  // Fallback configurations
  private getFallbackConfig(vehicleType: string): FareConfig {
    const configs: Record<string, FareConfig> = {
      hatchback: {
        vehicle_type: 'hatchback',
        base_fare: 50,
        per_km_rate: 12,
        per_minute_rate: 2,
        minimum_fare: 80,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      hatchback_ac: {
        vehicle_type: 'hatchback_ac',
        base_fare: 60,
        per_km_rate: 15,
        per_minute_rate: 2,
        minimum_fare: 100,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      sedan: {
        vehicle_type: 'sedan',
        base_fare: 60,
        per_km_rate: 15,
        per_minute_rate: 2,
        minimum_fare: 100,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      sedan_ac: {
        vehicle_type: 'sedan_ac',
        base_fare: 70,
        per_km_rate: 18,
        per_minute_rate: 2,
        minimum_fare: 120,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      suv: {
        vehicle_type: 'suv',
        base_fare: 80,
        per_km_rate: 18,
        per_minute_rate: 2,
        minimum_fare: 120,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      suv_ac: {
        vehicle_type: 'suv_ac',
        base_fare: 100,
        per_km_rate: 22,
        per_minute_rate: 2,
        minimum_fare: 150,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
    };

    return configs[vehicleType] || configs.sedan;
  }

  // Emergency fallback fare calculation - never returns null
  private getEmergencyFallbackFare(
    vehicleType: string,
    pickupCoords: { latitude: number; longitude: number },
    destinationCoords: { latitude: number; longitude: number }
  ): FareBreakdown {
    console.log('🚨 [FARE-CALC] Using emergency fallback fare for', vehicleType);
    
    // Calculate basic distance
    const distance = enhancedLocationService.calculateHaversineDistance(
      pickupCoords.latitude,
      pickupCoords.longitude,
      destinationCoords.latitude,
      destinationCoords.longitude
    );
    
    // Get fallback config
    const config = this.getFallbackConfig(vehicleType);
    
    // Simple calculation: base fare + (distance * per km rate)
    const baseFare = config.base_fare;
    const distanceFare = distance * config.per_km_rate;
    const totalFare = Math.max(baseFare + distanceFare, config.minimum_fare);
    
    console.log('🚨 [FARE-CALC] Emergency calculation for', vehicleType, ':', {
      distance: distance.toFixed(2) + 'km',
      baseFare: '₹' + baseFare,
      distanceFare: '₹' + distanceFare.toFixed(2),
      totalFare: '₹' + totalFare.toFixed(2),
      source: 'emergency_fallback'
    });
    
    return {
      baseFare: Math.round(baseFare),
      distanceFare: Math.round(distanceFare),
      timeFare: 0,
      surgeFare: 0,
      platformFee: 0,
      deadheadCharge: 0,
      totalFare: Math.round(totalFare),
      distance: Math.round(distance * 100) / 100,
      duration: Math.round((distance / 30) * 60),
      deadheadDistance: 0,
    };
  }

  private getFallbackOutstationConfig(vehicleType: string): any {
    const configs: Record<string, any> = {
      hatchback: {
        vehicle_type: 'hatchback',
        base_fare: 500,
        per_km_rate: 14, // This should match database
        driver_allowance_per_day: 300,
        night_charge_percent: 20,
        minimum_distance_km: 50,
        advance_booking_discount: 5,
        cancellation_fee: 200,
        toll_charges_included: false,
      },
      hatchback_ac: {
        vehicle_type: 'hatchback_ac',
        base_fare: 600,
        per_km_rate: 16,
        driver_allowance_per_day: 300,
        night_charge_percent: 20,
        minimum_distance_km: 50,
        advance_booking_discount: 5,
        cancellation_fee: 200,
        toll_charges_included: false,
      },
      sedan: {
        vehicle_type: 'sedan',
        base_fare: 700,
        per_km_rate: 18,
        driver_allowance_per_day: 400,
        night_charge_percent: 20,
        minimum_distance_km: 50,
        advance_booking_discount: 5,
        cancellation_fee: 200,
        toll_charges_included: false,
      },
      sedan_ac: {
        vehicle_type: 'sedan_ac',
        base_fare: 800,
        per_km_rate: 20,
        driver_allowance_per_day: 400,
        night_charge_percent: 20,
        minimum_distance_km: 50,
        advance_booking_discount: 5,
        cancellation_fee: 200,
        toll_charges_included: false,
      },
      suv: {
        vehicle_type: 'suv',
        base_fare: 1000,
        per_km_rate: 22,
        driver_allowance_per_day: 500,
        night_charge_percent: 20,
        minimum_distance_km: 50,
        advance_booking_discount: 5,
        cancellation_fee: 200,
        toll_charges_included: false,
      },
      suv_ac: {
        vehicle_type: 'suv_ac',
        base_fare: 1200,
        per_km_rate: 25,
        driver_allowance_per_day: 500,
        night_charge_percent: 20,
        minimum_distance_km: 50,
        advance_booking_discount: 5,
        cancellation_fee: 200,
        toll_charges_included: false,
      },
    };

    return configs[vehicleType] || configs.sedan;
  }

  private getAllFallbackOutstationConfigs(): any[] {
    const vehicleTypes = ['hatchback', 'hatchback_ac', 'sedan', 'sedan_ac', 'suv', 'suv_ac'];
    return vehicleTypes.map(type => this.getFallbackOutstationConfig(type));
  }

  private getAllFallbackConfigs(): FareConfig[] {
    const vehicleTypes = ['hatchback', 'hatchback_ac', 'sedan', 'sedan_ac', 'suv', 'suv_ac'];
    return vehicleTypes.map(type => this.getFallbackConfig(type));
  }

  private getFallbackConfigForBookingType(vehicleType: string, bookingType: string): FareConfig {
    const baseConfigs: Record<string, FareConfig> = {
      hatchback: {
        vehicle_type: 'hatchback',
        base_fare: 50,
        per_km_rate: 12,
        per_minute_rate: 2,
        minimum_fare: 80,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      hatchback_ac: {
        vehicle_type: 'hatchback_ac',
        base_fare: 60,
        per_km_rate: 15,
        per_minute_rate: 2,
        minimum_fare: 100,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      sedan: {
        vehicle_type: 'sedan',
        base_fare: 60,
        per_km_rate: 15,
        per_minute_rate: 2,
        minimum_fare: 100,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      sedan_ac: {
        vehicle_type: 'sedan_ac',
        base_fare: 70,
        per_km_rate: 18,
        per_minute_rate: 2,
        minimum_fare: 120,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      suv: {
        vehicle_type: 'suv',
        base_fare: 80,
        per_km_rate: 18,
        per_minute_rate: 2,
        minimum_fare: 120,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
      suv_ac: {
        vehicle_type: 'suv_ac',
        base_fare: 100,
        per_km_rate: 22,
        per_minute_rate: 2,
        minimum_fare: 150,
        surge_multiplier: 1.0,
        platform_fee_percent: 8.0,
      },
    };

    // Apply booking type multipliers
    const config = { ...baseConfigs[vehicleType] || baseConfigs.sedan };
    
    if (bookingType === 'outstation') {
      config.base_fare *= 2;
      config.per_km_rate *= 1.5;
      config.minimum_fare *= 3;
    } else if (bookingType === 'airport') {
      config.base_fare *= 3;
      config.per_km_rate *= 1.8;
      config.minimum_fare *= 4;
    }

    return config;
  }

  private getAllFallbackConfigsForBookingType(bookingType: string): FareConfig[] {
    const vehicleTypes = ['hatchback', 'hatchback_ac', 'sedan', 'sedan_ac', 'suv', 'suv_ac'];
    return vehicleTypes.map(type => this.getFallbackConfigForBookingType(type, bookingType));
  }

  // Calculate deadhead charges based on zone logic
  private async calculateDeadheadCharges(
    destinationCoords: { latitude: number; longitude: number },
    perKmRate: number
  ): Promise<{ charge: number; distance: number }> {
    try {
      console.log('🎯 [DEADHEAD] Calculating deadhead charges for destination:', destinationCoords);
      
      // Get Inner Ring and Outer Ring zones
      console.log('🔍 [DEADHEAD] Querying zones table for Inner Ring and Outer Ring...');
      const { data: zones, error } = await supabase
        .from('zones')
        .select('*')
        .in('name', ['Inner Ring', 'Outer Ring'])
        .eq('is_active', true);

      console.log('🔍 [DEADHEAD] Zones query result:', {
        hasError: !!error,
        errorMessage: error?.message,
        errorCode: error?.code,
        zonesFound: zones?.length || 0,
        zoneNames: zones?.map(z => z.name) || [],
        allZoneData: zones || []
      });

      if (error || !zones || zones.length === 0) {
        console.warn('⚠️ [DEADHEAD] No zones found, no deadhead charge applied:', {
          error: error?.message,
          zonesLength: zones?.length,
          queryUsed: "SELECT * FROM zones WHERE name IN ('Inner Ring', 'Outer Ring') AND is_active = true"
        });
        
        // Try to fetch all zones to see what's available
        console.log('🔍 [DEADHEAD] Checking all available zones in database...');
        const { data: allZones, error: allZonesError } = await supabase
          .from('zones')
          .select('id, name, is_active, center_latitude, center_longitude, radius_km')
          .limit(10);
        
        console.log('🔍 [DEADHEAD] All zones in database:', {
          hasError: !!allZonesError,
          errorMessage: allZonesError?.message,
          totalZones: allZones?.length || 0,
          zonesList: allZones?.map(z => ({
            id: z.id,
            name: z.name,
            is_active: z.is_active,
            center: { lat: z.center_latitude, lng: z.center_longitude },
            radius: z.radius_km
          })) || []
        });
        
        return { charge: 0, distance: 0 };
      }

      const innerRing = zones.find(z => z.name === 'Inner Ring');
      const outerRing = zones.find(z => z.name === 'Outer Ring');

      if (!innerRing || !outerRing) {
        console.warn('⚠️ [DEADHEAD] Inner Ring or Outer Ring not found, no deadhead charge applied');
        return { charge: 0, distance: 0 };
      }

      console.log('🎯 [DEADHEAD] Found zones:', {
        innerRing: { name: innerRing.name, radius: innerRing.radius_km },
        outerRing: { name: outerRing.name, radius: outerRing.radius_km }
      });

      // Check if destination is within Inner Ring
      const distanceToInnerCenter = this.calculateHaversineDistance(
        destinationCoords.latitude,
        destinationCoords.longitude,
        innerRing.center_latitude,
        innerRing.center_longitude
      );

      const isInInnerRing = distanceToInnerCenter <= innerRing.radius_km;

      // Check if destination is within Outer Ring
      const distanceToOuterCenter = this.calculateHaversineDistance(
        destinationCoords.latitude,
        destinationCoords.longitude,
        outerRing.center_latitude,
        outerRing.center_longitude
      );

      const isInOuterRing = distanceToOuterCenter <= outerRing.radius_km;

      console.log('🎯 [DEADHEAD] Zone analysis:', {
        destination: destinationCoords,
        distanceToInnerCenter: distanceToInnerCenter.toFixed(2) + 'km',
        distanceToOuterCenter: distanceToOuterCenter.toFixed(2) + 'km',
        innerRingRadius: innerRing.radius_km + 'km',
        outerRingRadius: outerRing.radius_km + 'km',
        isInInnerRing,
        isInOuterRing,
        zoneStatus: isInInnerRing ? 'Inner Ring' : isInOuterRing ? 'Between Inner and Outer Ring' : 'Outside Outer Ring'
      });

      // Apply deadhead charge only if destination is between inner and outer ring
      if (!isInInnerRing && isInOuterRing) {
        console.log('🎯 [DEADHEAD] Destination is between Inner and Outer Ring - calculating deadhead charge');
        
        // Calculate deadhead distance: distance from destination to inner ring boundary
        const deadheadDistance = Math.max(0, distanceToInnerCenter - innerRing.radius_km);
        
        // Deadhead charge: (deadhead distance / 2) * per km rate
        const deadheadCharge = (deadheadDistance / 2) * perKmRate;
        
        console.log('🎯 [DEADHEAD] Deadhead calculation:', {
          deadheadDistance: deadheadDistance.toFixed(2) + 'km',
          deadheadCharge: '₹' + deadheadCharge.toFixed(2),
          calculation: `(${deadheadDistance.toFixed(2)}km / 2) × ₹${perKmRate}/km = ₹${deadheadCharge.toFixed(2)}`
        });
        
        return { charge: deadheadCharge, distance: deadheadDistance };
      } else {
        console.log('🎯 [DEADHEAD] No deadhead charge applied:', {
          reason: isInInnerRing ? 'Destination within Inner Ring' : 'Destination outside Outer Ring (should be outstation)'
        });
        return { charge: 0, distance: 0 };
      }
    } catch (error) {
      console.error('❌ [DEADHEAD] Error calculating deadhead charges:', error);
      return { charge: 0, distance: 0 };
    }
  }

  // Helper method for distance calculation
  private calculateHaversineDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371; // Earth's radius in km
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  // Clear caches
  clearCache() {
    this.fareConfigCache.clear();
    this.routeCache.clear();
  }
}

export const fareCalculator = new FareCalculator();